// IPC Message Handler für Server-Antworten
if (window.ipc && window.ipc.onMessage) {
  window.ipc.onMessage((message) => {
    try {
      const data = JSON.parse(message);
      console.log("IPC received:", data);

      if (data.cmd === "epub_opened") {
        console.log("EPUB opened successfully:", data.payload);

        // Seite neu laden, um neues EPUB anzuzeigen
        setTimeout(() => {
          window.location.reload();
        }, 1000);
      } else if (data.cmd === "epub_error") {
        console.error("EPUB open error:", data.payload);
        alert(`Error loading EPUB: ${data.payload.error}`);

        // Button zurücksetzen
        const openFileButton = document.querySelector(".tts-open-file-button");
        if (openFileButton) {
          openFileButton.textContent = "Open eBook";
          openFileButton.disabled = false;
        }
      }
    } catch (e) {
      console.error("Error parsing IPC message:", e);
    }
  });
}
let currentSelection = "";
let socket;
let audioContext = null;
let nextStartTime = 0;
let activeSources = []; // Speicher für aktive Audio-Nodes
let currentRange = null;
let currentFullText = "";
let metadataQueue = [];
let currentHighlight = null;
let cursorMarker = null;
let cursorPosition = null; // { container: Node, offset: number }
let isPlaying = false;
let isPaused = false;
let playbackQueue = [];
let currentPlaybackIndex = 0;
let isContinuousPlayback = false;
let pausedAudioQueue = [];
let spokenTextLength = 0;
let currentPlaybackText = "";
const SAMPLE_RATE = 24000;
const SERVER_URL = "ws://127.0.0.1:63533/ws";

// 1. Rechtsklick abfangen
document.addEventListener("contextmenu", (event) => {
  const menu = document.getElementById("custom-menu");
  if (!menu) return;
  event.preventDefault();
  menu.style.left = `${event.pageX}px`;
  menu.style.top = `${event.pageY}px`;
  menu.style.display = "block";
});

// 2. Menü schließen bei Linksklick
document.addEventListener("click", (event) => {
  const menu = document.getElementById("custom-menu");
  if (menu) menu.style.display = "none";
  setCursorAtPosition(event);
});

document.addEventListener("selectionchange", () => {
  const sel = window.getSelection();
  const activeSelection = sel.toString().trim();
  if (activeSelection.length > 0) {
    currentSelection = activeSelection;
    if (sel.rangeCount > 0) {
      currentRange = sel.getRangeAt(0).cloneRange();
    } else {
      currentRange = null;
    }
    // Hide cursor marker when text is selected
    if (cursorMarker) {
      cursorMarker.style.display = "none";
    }
    // Remove cursor highlight
    const cursorHighlight = document.querySelector(".cursor-highlight");
    if (cursorHighlight) {
      cursorHighlight.classList.remove("cursor-highlight");
    }
    cursorPosition = null;
  } else {
    currentRange = null;
  }
  // Update button state
  updatePlaybackButtons();
});

function stopAudio() {
  // Stoppe alle aktuell geplanten/laufenden Audio-Buffer
  activeSources.forEach((source) => {
    try {
      source.stop();
      source.disconnect();
    } catch (e) {
      // Ignorieren, falls Source bereits gestoppt war
    }
  });
  activeSources = [];
  nextStartTime = 0;
  removeHighlight();
  metadataQueue = [];

  if (audioContext && audioContext.state !== "closed") {
    // Optional: Kurzes Suspend/Resume um den Audio-Graph zu resetten
    audioContext.resume();
  }
}

function highlightTextChunk(text) {
  removeHighlight();

  if (!text || text.trim().length === 0) {
    return;
  }

  const viewer = document.getElementById("viewer");
  if (!viewer) return;

  // Suche den Text im gesamten Viewer
  const walker = document.createTreeWalker(viewer, NodeFilter.SHOW_TEXT, null);

  let found = false;
  let currentNode = null;

  while (walker.nextNode()) {
    const node = walker.currentNode;
    const nodeText = node.textContent;

    // Suche nach dem Text in diesem Knoten
    const index = nodeText.indexOf(text);
    if (index !== -1) {
      currentNode = node;
      found = true;

      // Erstelle Range für den gefundenen Text
      const newRange = document.createRange();
      newRange.setStart(currentNode, index);
      newRange.setEnd(currentNode, index + text.length);

      // Markiere den Text
      currentHighlight = document.createElement("span");
      currentHighlight.className = "tts-highlight";
      newRange.surroundContents(currentHighlight);

      break;
    }
  }

  if (!found) {
    console.warn(
      "Could not find text chunk in document:",
      text.substring(0, 50) + "...",
    );
  }
}

function removeHighlight() {
  if (currentHighlight && currentHighlight.parentNode) {
    const parent = currentHighlight.parentNode;
    // Move all child nodes out of the highlight span before removing it
    while (currentHighlight.firstChild) {
      parent.insertBefore(currentHighlight.firstChild, currentHighlight);
    }
    parent.removeChild(currentHighlight);
    parent.normalize();
  }
  currentHighlight = null;

  // Entferne auch Cursor-Highlight, wenn Text vorgelesen wird
  const cursorHighlight = document.querySelector(".cursor-highlight");
  if (cursorHighlight) {
    cursorHighlight.classList.remove("cursor-highlight");
  }
}

function read() {
  initAudio();
  stopAudio(); // Lokal sofort stoppen

  const text = currentSelection;
  console.log("reading: " + text);

  // Einstellungen aktualisieren
  updateTTSSettings();

  if (text && socket.readyState === WebSocket.OPEN) {
    isPlaying = true;
    isPaused = false;
    playbackQueue = [];
    currentPlaybackIndex = 0;
    isContinuousPlayback = false; // Normale Auswahl, nicht kontinuierlich
    currentPlaybackText = text;
    spokenTextLength = 0;

    socket.send(
      JSON.stringify({
        type: "STOP",
      }),
    );
    socket.send(
      JSON.stringify({
        type: "SPEAK",
        content: text,
        settings: ttsSettings,
      }),
    );
    console.log("Anfrage gesendet:", text, "with settings:", ttsSettings);
    updatePlaybackButtons();
  }
}

function pausePlayback() {
  if (!isPlaying) return;

  if (isPaused) {
    // Resume playback
    isPaused = false;
    if (audioContext && audioContext.state === "suspended") {
      audioContext.resume();
    }

    // Wenn es kontinuierliche Wiedergabe ist, starte ab der gespeicherten Position neu
    if (isContinuousPlayback && currentPlaybackText && spokenTextLength > 0) {
      const remainingText = currentPlaybackText.substring(spokenTextLength);
      if (remainingText.length > 0) {
        console.log(
          `Resuming continuous playback from position ${spokenTextLength}/${currentPlaybackText.length}`,
        );
        if (socket && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: "STOP" }));
          socket.send(
            JSON.stringify({
              type: "SPEAK",
              content: remainingText,
              settings: ttsSettings,
            }),
          );
        }
      } else {
        console.log("Continuous playback completed, nothing to resume");
        isPlaying = false;
        updatePlaybackButtons();
      }
    }

    console.log("Playback resumed");
  } else {
    // Pause playback
    isPaused = true;
    if (audioContext && audioContext.state === "running") {
      audioContext.suspend();
    }

    // Wenn es kontinuierliche Wiedergabe ist, stoppe den Server
    if (
      isContinuousPlayback &&
      socket &&
      socket.readyState === WebSocket.OPEN
    ) {
      socket.send(JSON.stringify({ type: "STOP" }));
      console.log("Stopped server TTS generation for pause");
    }

    console.log("Playback paused");
  }
  updatePlaybackButtons();
}

function stopPlayback() {
  isPlaying = false;
  isPaused = false;
  playbackQueue = [];
  currentPlaybackIndex = 0;
  isContinuousPlayback = false;
  currentPlaybackText = "";
  spokenTextLength = 0;
  pausedAudioQueue = [];

  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(
      JSON.stringify({
        type: "STOP",
      }),
    );
  }

  stopAudio();
  console.log("Playback stopped");
  updatePlaybackButtons();
}

function updatePlaybackButtons() {
  const playButton = document.querySelector(".tts-play-button");
  const pauseButton = document.querySelector(".tts-pause-button");
  const stopButton = document.querySelector(".tts-stop-button");
  const openFileButton = document.querySelector(".tts-open-file-button");

  if (playButton) {
    const sel = window.getSelection();
    const hasSelection = sel.toString().trim().length > 0 || currentSelection.length > 0;
    const hasCursor = cursorPosition !== null;

    const canPlay = hasSelection || hasCursor;
    playButton.disabled = !canPlay;

    // Update button text based on selection
    if (hasSelection) {
      playButton.textContent = "Play selection";
    } else if (hasCursor) {
      playButton.textContent = "Play from cursor";
    }
  }

  if (pauseButton) {
    if (isPlaying) {
      pauseButton.textContent = isPaused ? "Resume" : "Pause";
      pauseButton.disabled = false;
    } else {
      pauseButton.textContent = "Pause";
      pauseButton.disabled = true;
    }
  }

  if (stopButton) {
    stopButton.disabled = !isPlaying;
  }

  if (openFileButton) {
    // Open file button sollte immer aktiv sein, außer während des Ladens
    // (wird separat in openEpubFile gehandhabt)
  }
}

function invoke(cmd, payload = {}) {
  if (window.ipc && window.ipc.postMessage) {
    const jsonString = JSON.stringify({ cmd: cmd, payload: payload });
    console.log(`IPC sending: ${cmd}`, payload);
    window.ipc.postMessage(jsonString);
  } else {
    console.warn(`IPC not available for command: ${cmd}`);
    // Fallback für Entwicklung: Simuliere Erfolg
    if (cmd === "open_epub") {
      console.log("Simulating EPUB open (IPC not available)");
      setTimeout(() => {
        const openFileButton = document.querySelector(".tts-open-file-button");
        if (openFileButton) {
          openFileButton.textContent = "Open eBook";
          openFileButton.disabled = false;
        }
      }, 1000);
    }
  }
}

function connect() {
  socket = new WebSocket(SERVER_URL);
  socket.binaryType = "arraybuffer";

  socket.onopen = () => {
    console.log("Verbunden mit TTS-Server");
    // Initiale Einstellungen senden
    updateTTSSettings();
    // Play Button aktivieren
    updatePlaybackButtons();
  };

  socket.onclose = () => {
    // Play Button deaktivieren
    updatePlaybackButtons();
    setTimeout(connect, 2000);
  };

  socket.onmessage = (event) => {
    if (typeof event.data === "string") {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "text_chunk") {
          metadataQueue.push(msg);
          console.log("Text chunk metadata:", msg);
        }
      } catch (e) {
        console.error("Failed to parse message:", e);
      }
    } else if (event.data instanceof ArrayBuffer) {
      handleAudioChunk(event.data);
    }
  };
}

function initAudio() {
  if (!audioContext) {
    audioContext = new (window.AudioContext || window.webkitAudioContext)({
      sampleRate: SAMPLE_RATE,
    });
  }
  if (audioContext.state === "suspended") {
    audioContext.resume();
  }
}

function handleAudioChunk(arrayBuffer) {
  if (!isPlaying || isPaused) {
    return;
  }

  initAudio();

  const i16Array = new Int16Array(arrayBuffer);
  const f32Array = new Float32Array(i16Array.length);
  for (let i = 0; i < i16Array.length; i++) {
    f32Array[i] = i16Array[i] / 32768.0;
  }

  const audioBuffer = audioContext.createBuffer(
    1,
    f32Array.length,
    SAMPLE_RATE,
  );
  audioBuffer.getChannelData(0).set(f32Array);

  const source = audioContext.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(audioContext.destination);

  // Event-Handler zum Aufräumen, wenn das Stück fertig gespielt hat
  source.onended = () => {
    activeSources = activeSources.filter((s) => s !== source);
    if (activeSources.length === 0) {
      setTimeout(() => {
        if (activeSources.length === 0 && isPlaying) {
          isPlaying = false;
          isPaused = false;
          currentSelection = "";
          removeHighlight();
          updatePlaybackButtons();
        }
      }, 500);
    }
  };

  const currentTime = audioContext.currentTime;
  if (nextStartTime < currentTime) {
    nextStartTime = currentTime + 0.05;
  }

  // Vor dem Starten des Audio-Chunks: Hole Metadaten aus der Queue und markiere Text
  if (metadataQueue.length > 0) {
    const metadata = metadataQueue.shift();
    removeHighlight();
    highlightTextChunk(metadata.text);
    // Aktualisiere gesprochene Textlänge für Pause/Resume
    spokenTextLength += metadata.text.length;
  }

  source.start(nextStartTime);
  activeSources.push(source); // Node registrieren

  nextStartTime += audioBuffer.duration;
}

// Initialisierung
connect();

// CSS für TTS Control Panel
const ttsControlCSS = `
.tts-control-panel {
  position: fixed;
  top: 0;
  left: 50%;
  transform: translateX(-50%);
  z-index: 10001;
  font-family: sans-serif;
  font-size: 14px;
}

.tts-toggle-button {
  background: #007bff;
  color: white;
  border: none;
  border-radius: 0 0 8px 8px;
  padding: 8px 16px;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 8px;
  box-shadow: 0 2px 5px rgba(0,0,0,0.2);
  transition: all 0.2s;
}

.tts-toggle-button:hover {
  background: #0056b3;
}

.tts-toggle-button .arrow {
  transition: transform 0.2s;
}

.tts-toggle-button.expanded .arrow {
  transform: rotate(180deg);
}

.tts-control-menu {
  background: white;
  border-radius: 0 0 8px 8px;
  box-shadow: 0 4px 10px rgba(0,0,0,0.15);
  padding: 16px;
  margin-top: 0;
  display: none;
  flex-direction: column;
  gap: 12px;
  min-width: 250px;
  transform: translateY(-100%);
  opacity: 0;
  transition: transform 0.3s ease, opacity 0.3s ease, display 0.3s allow-discrete;
}

.tts-control-menu.expanded {
  display: flex;
  transform: translateY(0);
  opacity: 1;
}

.tts-control-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.tts-control-group label {
  font-weight: bold;
  color: #333;
}

.tts-speed-slider {
  width: 100%;
}

.tts-language-select {
  padding: 6px;
  border-radius: 4px;
  border: 1px solid #ccc;
}

.tts-play-button {
  background: #28a745;
  color: white;
  border: none;
  border-radius: 4px;
  padding: 10px 16px;
  cursor: pointer;
  font-weight: bold;
  transition: background 0.2s;
}

.tts-play-button:hover {
  background: #218838;
}

.tts-play-button:disabled {
  background: #6c757d;
  cursor: not-allowed;
}

.tts-control-buttons {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}

.tts-pause-button {
  background: #ffc107;
  color: #212529;
  border: none;
  border-radius: 4px;
  padding: 10px 16px;
  cursor: pointer;
  font-weight: bold;
  transition: background 0.2s;
  flex: 1;
}

.tts-pause-button:hover {
  background: #e0a800;
}

.tts-stop-button {
  background: #dc3545;
  color: white;
  border: none;
  border-radius: 4px;
  padding: 10px 16px;
  cursor: pointer;
  font-weight: bold;
  transition: background 0.2s;
  flex: 1;
}

.tts-stop-button:hover {
  background: #c82333;
}

.tts-pause-button:disabled,
.tts-stop-button:disabled {
  background: #6c757d;
  cursor: not-allowed;
}

.tts-open-file-button {
  background: #6f42c1;
  color: white;
  border: none;
  border-radius: 4px;
  padding: 10px 16px;
  cursor: pointer;
  font-weight: bold;
  transition: background 0.2s;
  width: 100%;
  margin-top: 8px;
}

.tts-open-file-button:hover {
  background: #5a32a3;
}

.file-input-hidden {
  display: none;
}

.cursor-marker {
  position: absolute;
  width: 2px;
  height: 1.2em;
  background-color: #007bff;
  animation: blink 1s infinite;
  pointer-events: none;
  z-index: 10000;
}

@keyframes blink {
  0%, 50% { opacity: 1; }
  51%, 100% { opacity: 0; }
}

.cursor-highlight {
  background-color: rgba(0, 123, 255, 0.1);
}
`;

// Globale Variablen für Einstellungen
let ttsSpeed = 1.0;
let ttsLanguage = "en";
let ttsSettings = {
  voice: "en-us",
  speed: 1.0,
  style_index: 10,
  language: "en",
};

function updateTTSSettings() {
  ttsSettings.voice = ttsLanguage === "de" ? "de" : "en-us";
  ttsSettings.speed = ttsSpeed;
  ttsSettings.language = ttsLanguage;

  sendSettingsToServer();
}

function sendSettingsToServer() {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(
      JSON.stringify({
        type: "UPDATE_SETTINGS",
        settings: ttsSettings,
      }),
    );
    console.log("Settings sent to server:", ttsSettings);
  }
}

function createTTSControlPanel() {
  // CSS einfügen (inklusive Cursor-Marker)
  const style = document.createElement("style");
  style.textContent = ttsControlCSS;
  document.head.appendChild(style);

  // Cursor-Marker Element erstellen
  cursorMarker = document.createElement("div");
  cursorMarker.className = "cursor-marker";
  cursorMarker.style.display = "none";
  document.body.appendChild(cursorMarker);

  // Container erstellen
  const container = document.createElement("div");
  container.className = "tts-control-panel";

  // Toggle Button
  const toggleButton = document.createElement("button");
  toggleButton.className = "tts-toggle-button";
  toggleButton.innerHTML = `
    <span class="arrow">▼</span>
    <span class="label">TTS Controls</span>
  `;

  // Control Menu
  const controlMenu = document.createElement("div");
  controlMenu.className = "tts-control-menu";

  // Play Button
  const playButton = document.createElement("button");
  playButton.className = "tts-play-button";
  playButton.textContent = "Play selection";
  playButton.title = "Play selected text or from cursor position";
  playButton.disabled = true;

  // Control Buttons Container
  const controlButtons = document.createElement("div");
  controlButtons.className = "tts-control-buttons";

  // Pause Button
  const pauseButton = document.createElement("button");
  pauseButton.className = "tts-pause-button";
  pauseButton.textContent = "Pause";
  pauseButton.disabled = true;

  // Stop Button
  const stopButton = document.createElement("button");
  stopButton.className = "tts-stop-button";
  stopButton.textContent = "Stop";
  stopButton.disabled = true;

  // Add buttons to container
  controlButtons.appendChild(pauseButton);
  controlButtons.appendChild(stopButton);

  // Open File Button
  const openFileButton = document.createElement("button");
  openFileButton.className = "tts-open-file-button";
  openFileButton.textContent = "Open eBook";
  openFileButton.title = "Open a new EPUB file";

  // Hidden file input
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.className = "file-input-hidden";
  fileInput.accept = ".epub,.EPUB";

  // Speed Control
  const speedGroup = document.createElement("div");
  speedGroup.className = "tts-control-group";
  speedGroup.innerHTML = `
    <label for="tts-speed">Speed:</label>
    <input type="range" id="tts-speed" class="tts-speed-slider" min="0.5" max="2.0" step="0.1" value="1.0">
    <span id="tts-speed-value">1.0x</span>
  `;

  // Language Control
  const languageGroup = document.createElement("div");
  languageGroup.className = "tts-control-group";
  languageGroup.innerHTML = `
    <label for="tts-language">Language:</label>
    <select id="tts-language" class="tts-language-select">
      <option value="en">English</option>
      <option value="de">German</option>
    </select>
  `;

  // Elemente zusammenbauen
  controlMenu.appendChild(playButton);
  controlMenu.appendChild(controlButtons);
  controlMenu.appendChild(speedGroup);
  controlMenu.appendChild(languageGroup);
  controlMenu.appendChild(openFileButton);
  controlMenu.appendChild(fileInput);
  container.appendChild(toggleButton);
  container.appendChild(controlMenu);
  document.body.appendChild(container);

  // Event Handler
  container.addEventListener("mousedown", (e) => {
    if (["SELECT", "INPUT", "TEXTAREA"].includes(e.target.tagName)) return;
    e.preventDefault();
    const sel = window.getSelection();
    if (sel.rangeCount > 0 && sel.toString().trim().length > 0) {
      const savedRange = sel.getRangeAt(0).cloneRange();
      requestAnimationFrame(() => {
        const s = window.getSelection();
        if (s.toString().trim().length === 0) {
          s.removeAllRanges();
          s.addRange(savedRange);
        }
      });
    }
  });
  toggleButton.addEventListener("click", (e) => {
    e.stopPropagation();
    const isExpanded = toggleButton.classList.contains("expanded");
    if (isExpanded) {
      // Start closing animation
      controlMenu.classList.remove("expanded");
      // Wait for animation to complete before hiding
      setTimeout(() => {
        toggleButton.classList.remove("expanded");
      }, 300);
    } else {
      // Show and animate in
      toggleButton.classList.add("expanded");
      // Force reflow to ensure transition starts from initial state
      void controlMenu.offsetWidth;
      controlMenu.classList.add("expanded");
    }
  });

  // Close menu when clicking outside
  document.addEventListener("click", (e) => {
    if (
      !container.contains(e.target) &&
      toggleButton.classList.contains("expanded")
    ) {
      // Start closing animation
      controlMenu.classList.remove("expanded");
      // Wait for animation to complete before hiding
      setTimeout(() => {
        toggleButton.classList.remove("expanded");
      }, 300);
    }
  });

  // Speed Slider
  const speedSlider = speedGroup.querySelector("#tts-speed");
  const speedValue = speedGroup.querySelector("#tts-speed-value");

  speedSlider.addEventListener("input", (e) => {
    ttsSpeed = parseFloat(e.target.value);
    speedValue.textContent = `${ttsSpeed.toFixed(1)}x`;
    updateTTSSettings();
    console.log("Speed set to:", ttsSpeed);
  });

  // Language Select
  const languageSelect = languageGroup.querySelector("#tts-language");
  languageSelect.value = ttsLanguage;

  languageSelect.addEventListener("change", (e) => {
    ttsLanguage = e.target.value;
    updateTTSSettings();
    console.log("Language set to:", ttsLanguage);
  });

  // Play Button
  playButton.addEventListener("click", () => {
    const liveSelection = window.getSelection().toString().trim();
    const hasSelection = liveSelection.length > 0 || currentSelection.length > 0;

    if (hasSelection) {
      read();
    } else if (cursorPosition) {
      startContinuousPlaybackFromCursor();
    }
  });

  // Pause Button
  pauseButton.addEventListener("mousedown", (e) => e.preventDefault());
  pauseButton.addEventListener("click", pausePlayback);

  // Stop Button
  stopButton.addEventListener("mousedown", (e) => e.preventDefault());
  stopButton.addEventListener("click", stopPlayback);

  // Open File Button
  openFileButton.addEventListener("click", () => {
    fileInput.click();
  });

  // File Input Change
  fileInput.addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (file) {
      openEpubFile(file);
    }
  });

  // Initial state
  updatePlaybackButtons();

  // Selection ändert sich
  document.addEventListener("selectionchange", updatePlaybackButtons);

  // Click event to detect cursor position
  document.addEventListener("click", updatePlaybackButtons);

  return {
    container,
    toggleButton,
    controlMenu,
    playButton,
    speedSlider,
    languageSelect,
  };
}

function readFromCursor() {
  // Text ab Cursor-Position auswählen
  const sel = window.getSelection();
  if (sel.rangeCount === 0) {
    console.warn("No selection range available");
    return;
  }

  const range = sel.getRangeAt(0);
  const startContainer = range.startContainer;
  const startOffset = range.startOffset;

  if (!startContainer) {
    console.error("Start container is null");
    return;
  }

  // Einen neuen Range erstellen, der vom Cursor bis zum Ende des Textknotens/Paragraphs geht
  const newRange = document.createRange();
  let savedRanges;

  try {
    // Versuche, bis zum Ende des aktuellen Textabschnitts zu gehen
    if (startContainer.nodeType === Node.TEXT_NODE) {
      // Bis zum Ende des Textknotens
      const textLength = startContainer.textContent?.length || 0;
      if (startOffset >= textLength) {
        console.warn("Cursor position beyond text length");
        return;
      }
      newRange.setStart(startContainer, startOffset);
      newRange.setEnd(startContainer, textLength);
    } else {
      // Bis zum Ende des Elements
      const element =
        startContainer.nodeType === Node.ELEMENT_NODE
          ? startContainer
          : startContainer.parentElement;

      if (!element) {
        console.error("Cannot find parent element");
        return;
      }

      // Versuche, bis zum Ende des Elements oder bis zum nächsten Satzende zu gehen
      newRange.setStart(startContainer, startOffset);

      // Finde das nächstgelegene Block-Element (p, div, section, etc.)
      let blockElement = element;
      while (
        blockElement &&
        !["P", "DIV", "SECTION", "ARTICLE", "LI", "TD", "BLOCKQUOTE"].includes(
          blockElement.tagName,
        )
      ) {
        blockElement = blockElement.parentElement;
        if (!blockElement || blockElement === document.body) break;
      }

      if (blockElement && blockElement !== document.body) {
        // Bis zum Ende des Block-Elements
        newRange.setEnd(blockElement, blockElement.childNodes.length);
      } else {
        // Fallback: Bis zum Ende des ursprünglichen Elements
        newRange.setEnd(element, element.childNodes.length);
      }
    }

    // Temporär den Range setzen, um Text zu erhalten
    savedRanges = [];
    for (let i = 0; i < sel.rangeCount; i++) {
      savedRanges.push(sel.getRangeAt(i));
    }
    sel.removeAllRanges();
    sel.addRange(newRange);

    const text = sel.toString().trim();

    // Originale Ranges wiederherstellen
    sel.removeAllRanges();
    savedRanges.forEach((r) => {
      try {
        sel.addRange(r);
      } catch (e) {
        console.warn("Failed to restore range:", e);
      }
    });

    if (text && text.length > 0) {
      currentSelection = text;
      currentRange = newRange.cloneRange();
      read();
    } else {
      console.warn("No text found from cursor position");
      // Versuche alternative Methode: Suche nach nächstem Satzende
      const alternativeText = findTextFromCursor(range);
      if (alternativeText && alternativeText.length > 0) {
        currentSelection = alternativeText;
        currentRange = range.cloneRange();
        // Erweitere Range für den gefundenen Text (vereinfacht)
        read();
      }
    }
  } catch (error) {
    console.error("Error in readFromCursor:", error);
    // Stelle die Auswahl sicher wieder her
    sel.removeAllRanges();
    for (
      let i = 0;
      i < Math.min(savedRanges?.length || 0, sel.rangeCount);
      i++
    ) {
      try {
        sel.addRange(savedRanges[i]);
      } catch (e) {
        // Ignoriere Fehler bei Wiederherstellung
      }
    }
  }
}

// Hilfsfunktion um Text ab Cursor zu finden (alternative Methode)
function findTextFromCursor(originalRange) {
  try {
    const container = originalRange.startContainer;
    const offset = originalRange.startOffset;

    if (container.nodeType === Node.TEXT_NODE) {
      const text = container.textContent || "";
      const substring = text.substring(offset);

      // Versuche, bis zum nächsten Satzende zu finden (. ! ?)
      const sentenceEndMatch = substring.match(/[^.?!]*[.?!]/);
      if (sentenceEndMatch) {
        return sentenceEndMatch[0];
      }
      // Ansonsten nimm den Rest des Textes
      return substring;
    }
  } catch (e) {
    console.error("Error in findTextFromCursor:", e);
  }
  return "";
}

// Funktion zum Setzen des Cursors an Klickposition
function setCursorAtPosition(event) {
  // Verhindere, dass Klicks auf das TTS-Control-Panel den Cursor setzen
  const ttsPanel = document.querySelector(".tts-control-panel");
  if (ttsPanel && ttsPanel.contains(event.target)) {
    return;
  }

  // Entferne vorherigen Cursor-Highlight
  const prevHighlight = document.querySelector(".cursor-highlight");
  if (prevHighlight) {
    prevHighlight.classList.remove("cursor-highlight");
  }

  // Verstecke Marker
  if (cursorMarker) {
    cursorMarker.style.display = "none";
  }

  // Finde das geklickte Text-Element
  const viewer = document.getElementById("viewer");
  if (!viewer) {
    cursorPosition = null;
    return;
  }

  // Prüfe, ob der Klick innerhalb des Viewers ist (oder in einem Kind-Element)
  let clickInViewer = viewer.contains(event.target);
  if (!clickInViewer) {
    // Überprüfe, ob das Event-Target ein TextNode ist, dessen Parent im Viewer ist
    let element = event.target;
    while (element && element !== document.body) {
      if (element === viewer) {
        clickInViewer = true;
        break;
      }
      element = element.parentElement;
    }
  }

  if (!clickInViewer) {
    cursorPosition = null;
    return;
  }

  // Versuche, die genaue Textposition zu finden
  const x = event.clientX;
  const y = event.clientY;

  // Verstecke temporär den Cursor-Marker, um Document.caretPositionFromPoint zu verwenden
  if (document.caretPositionFromPoint) {
    const caretPos = document.caretPositionFromPoint(x, y);
    if (caretPos && caretPos.offsetNode) {
      cursorPosition = {
        node: caretPos.offsetNode,
        offset: caretPos.offset,
      };
      showCursorMarker(caretPos.offsetNode, caretPos.offset);
      highlightCursorNode(caretPos.offsetNode);
      return;
    }
  }

  // Fallback: caretRangeFromPoint (WebKit)
  if (document.caretRangeFromPoint) {
    const range = document.caretRangeFromPoint(x, y);
    if (range && range.startContainer) {
      cursorPosition = {
        node: range.startContainer,
        offset: range.startOffset,
      };
      showCursorMarker(range.startContainer, range.startOffset);
      highlightCursorNode(range.startContainer);
      return;
    }
  }

  // Fallback: Versuche, das Text-Element zu finden
  let target = event.target;
  while (
    target &&
    target.nodeType !== Node.TEXT_NODE &&
    target.childNodes.length > 0
  ) {
    target = target.childNodes[0];
  }

  if (target && target.nodeType === Node.TEXT_NODE) {
    // Setze Cursor an den Anfang des Textknotens
    cursorPosition = {
      node: target,
      offset: 0,
    };
    showCursorMarker(target, 0);
    highlightCursorNode(target);
  } else {
    cursorPosition = null;
  }
}

// Funktion zum Anzeigen des Cursor-Markers
function showCursorMarker(node, offset) {
  if (!cursorMarker) return;

  const range = document.createRange();
  try {
    range.setStart(node, offset);
    range.collapse(true);

    const rect = range.getClientRect();
    if (rect.width === 0 && rect.height === 0) {
      // Fallback: Verwende das umgebende Element
      const parentElement =
        node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
      if (parentElement) {
        const parentRect = parentElement.getBoundingClientRect();
        cursorMarker.style.left = `${parentRect.left + window.scrollX}px`;
        cursorMarker.style.top = `${parentRect.top + window.scrollY}px`;
        cursorMarker.style.height = `${parentRect.height}px`;
      }
    } else {
      cursorMarker.style.left = `${rect.left + window.scrollX}px`;
      cursorMarker.style.top = `${rect.top + window.scrollY}px`;
      cursorMarker.style.height = `${rect.height}px`;
    }
    cursorMarker.style.display = "block";
  } catch (error) {
    console.warn("Could not show cursor marker:", error);
  }
}

// Hilfsfunktion zum Hervorheben des Textknotens mit Cursor
function highlightCursorNode(node) {
  // Entferne vorherigen Highlight
  const prevHighlight = document.querySelector(".cursor-highlight");
  if (prevHighlight) {
    prevHighlight.classList.remove("cursor-highlight");
  }

  // Füge Highlight zum Parent-Element hinzu (für bessere Sichtbarkeit)
  if (node.nodeType === Node.TEXT_NODE && node.parentElement) {
    node.parentElement.classList.add("cursor-highlight");
  }
}

// Funktion zum Aktualisieren der Cursor-Marker-Position bei Scroll oder Resize
function updateCursorMarkerPosition() {
  if (cursorPosition && cursorMarker && cursorMarker.style.display !== "none") {
    showCursorMarker(cursorPosition.node, cursorPosition.offset);
  }
}

// Start kontinuierliche Wiedergabe ab Cursor-Position
function startContinuousPlaybackFromCursor() {
  if (!cursorPosition) return;

  // Finde alle verbleibenden Text ab Cursor-Position
  const allText = extractAllTextFromCursor(
    cursorPosition.node,
    cursorPosition.offset,
  );
  if (allText && allText.length > 0) {
    currentSelection = allText;
    isPlaying = true;
    isPaused = false;
    playbackQueue = [];
    currentPlaybackIndex = 0;
    isContinuousPlayback = true; // Markiere als kontinuierliche Wiedergabe
    currentPlaybackText = allText;
    spokenTextLength = 0;

    initAudio();
    stopAudio(); // Lokal sofort stoppen
    updateTTSSettings();

    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: "STOP",
        }),
      );
      socket.send(
        JSON.stringify({
          type: "SPEAK",
          content: allText,
          settings: ttsSettings,
        }),
      );
      console.log(
        "Continuous playback started from cursor, text length:",
        allText.length,
      );
      updatePlaybackButtons();
    }
    return true;
  }

  return false;
}

// Extrahiert ALLEN Text ab Cursor-Position bis zum Ende des Dokuments
function extractAllTextFromCursor(startNode, startOffset) {
  let currentNode = startNode;
  let currentOffset = startOffset;
  let extractedText = "";

  // Erste Portion: Text ab Cursor im aktuellen Knoten
  if (currentNode.nodeType === Node.TEXT_NODE) {
    const text = currentNode.textContent || "";
    extractedText = text.substring(currentOffset);
  }

  // Gehe zum nächsten Knoten
  let nextNode = getNextTextNode(currentNode);

  // Sammle Text von allen folgenden Knoten
  while (nextNode) {
    if (nextNode.nodeType === Node.TEXT_NODE) {
      extractedText += nextNode.textContent || "";
    }
    nextNode = getNextTextNode(nextNode);
  }

  return extractedText.trim();
}

// Hilfsfunktion: Finde nächsten Textknoten im Dokument
function getNextTextNode(node) {
  // Wenn es ein Geschwister gibt, durchsuche es und seine Kinder
  if (node.nextSibling) {
    return findFirstTextNodeInTree(node.nextSibling);
  }

  // Ansonsten gehe zum Parent und suche dessen nächstes Geschwister
  let parent = node.parentNode;
  while (parent && parent !== document.body) {
    if (parent.nextSibling) {
      return findFirstTextNodeInTree(parent.nextSibling);
    }
    parent = parent.parentNode;
  }

  return null;
}

// Funktion zum Öffnen eines EPUB-Files
function openEpubFile(file) {
  if (!file || !file.name.toLowerCase().endsWith(".epub")) {
    alert("Please select a valid EPUB file");
    return;
  }

  console.log("Opening EPUB file:", file.name);

  // FileReader verwenden, um die Datei als ArrayBuffer zu lesen
  const reader = new FileReader();

  reader.onload = function (e) {
    const arrayBuffer = e.target.result;
    // Konvertiere ArrayBuffer zu Base64 für einfachere Übertragung
    const bytes = new Uint8Array(arrayBuffer);
    let binary = "";
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    const base64 = btoa(binary);

    // Sende an den Server über fetch
    const openFileButton = document.querySelector(".tts-open-file-button");
    if (openFileButton) {
      openFileButton.textContent = "Loading...";
      openFileButton.disabled = true;
    }

    fetch("/load-epub", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: file.name,
        content: base64,
      }),
    })
      .then((response) => response.json())
      .then((data) => {
        console.log("Server response:", data);
        if (data.success) {
          // Seite neu laden, um neues EPUB anzuzeigen
          window.location.reload();
        } else {
          alert(`Error loading EPUB: ${data.filename}`);
          if (openFileButton) {
            openFileButton.textContent = "Open eBook";
            openFileButton.disabled = false;
          }
        }
      })
      .catch((error) => {
        console.error("Error loading EPUB:", error);
        alert("Error loading EPUB file");
        if (openFileButton) {
          openFileButton.textContent = "Open eBook";
          openFileButton.disabled = false;
        }
      });

    console.log(`EPUB file "${file.name}" sent to server`);
  };

  reader.onerror = function (e) {
    console.error("Error reading file:", e);
    alert("Error reading EPUB file");

    // Button zurücksetzen
    const openFileButton = document.querySelector(".tts-open-file-button");
    if (openFileButton) {
      openFileButton.textContent = "Open eBook";
      openFileButton.disabled = false;
    }
  };

  reader.readAsArrayBuffer(file);
}

// Verbessere die Cursor-Positionierung bei Klick
function setCursorAtPosition(event) {
  // Verhindere, dass Klicks auf das TTS-Control-Panel den Cursor setzen
  const ttsPanel = document.querySelector(".tts-control-panel");
  if (ttsPanel && ttsPanel.contains(event.target)) {
    return;
  }

  // Entferne vorherigen Cursor-Highlight
  const prevHighlight = document.querySelector(".cursor-highlight");
  if (prevHighlight) {
    prevHighlight.classList.remove("cursor-highlight");
  }

  // Verstecke Marker
  if (cursorMarker) {
    cursorMarker.style.display = "none";
  }

  // Finde das geklickte Text-Element
  const viewer = document.getElementById("viewer");
  if (!viewer) {
    cursorPosition = null;
    return;
  }

  // Prüfe, ob der Klick innerhalb des Viewers ist
  let clickInViewer = viewer.contains(event.target);
  if (!clickInViewer) {
    // Überprüfe, ob das Event-Target ein TextNode ist, dessen Parent im Viewer ist
    let element = event.target;
    while (element && element !== document.body) {
      if (element === viewer) {
        clickInViewer = true;
        break;
      }
      element = element.parentElement;
    }
  }

  if (!clickInViewer) {
    cursorPosition = null;
    return;
  }

  // Versuche, die genaue Textposition zu finden
  const x = event.clientX;
  const y = event.clientY;

  // Erste Methode: caretPositionFromPoint (Firefox)
  if (document.caretPositionFromPoint) {
    const caretPos = document.caretPositionFromPoint(x, y);
    if (caretPos && caretPos.offsetNode) {
      cursorPosition = {
        node: caretPos.offsetNode,
        offset: caretPos.offset,
      };
      showCursorMarker(caretPos.offsetNode, caretPos.offset);
      highlightCursorNode(caretPos.offsetNode);
      updatePlaybackButtons();
      return;
    }
  }

  // Zweite Methode: caretRangeFromPoint (Chrome, Safari)
  if (document.caretRangeFromPoint) {
    const range = document.caretRangeFromPoint(x, y);
    if (range && range.startContainer) {
      cursorPosition = {
        node: range.startContainer,
        offset: range.startOffset,
      };
      showCursorMarker(range.startContainer, range.startOffset);
      highlightCursorNode(range.startContainer);
      updatePlaybackButtons();
      return;
    }
  }

  // Fallback: Versuche, das Text-Element zu finden
  let target = event.target;

  // Gehe zum tiefsten Element am Klickpunkt
  const elementsAtPoint = document.elementsFromPoint(x, y);
  for (const element of elementsAtPoint) {
    if (viewer.contains(element)) {
      target = element;
      break;
    }
  }

  // Finde den nächstgelegenen Textknoten
  let textNode = findNearestTextNode(target);
  if (textNode && textNode.nodeType === Node.TEXT_NODE) {
    // Verwende verbesserte Offset-Schätzung
    const offset = estimateOffsetInTextNode(textNode, x, y);

    cursorPosition = {
      node: textNode,
      offset: offset,
    };
    showCursorMarker(textNode, offset);
    highlightCursorNode(textNode);
    updatePlaybackButtons();
  } else {
    cursorPosition = null;
  }
}

// Hilfsfunktion: Finde den nächstgelegenen Textknoten
function findNearestTextNode(element) {
  if (!element) return null;

  // Wenn es selbst ein Textknoten ist
  if (element.nodeType === Node.TEXT_NODE) {
    return element;
  }

  // Wenn es ein Element mit Textinhalt ist
  if (element.nodeType === Node.ELEMENT_NODE) {
    // Suche nach Textknoten in den Kindern
    const walker = document.createTreeWalker(
      element,
      NodeFilter.SHOW_TEXT,
      null,
    );

    const textNodes = [];
    let node;
    while ((node = walker.nextNode())) {
      textNodes.push(node);
    }

    if (textNodes.length > 0) {
      // Rücke den ersten Textknoten
      return textNodes[0];
    }
  }

  // Versuche, den Parent zu durchsuchen
  if (element.parentElement) {
    return findNearestTextNode(element.parentElement);
  }

  return null;
}

// Genauere Offset-Schätzung in einem Textknoten basierend auf Klickposition
function estimateOffsetInTextNode(textNode, clickX, clickY) {
  if (!textNode || textNode.nodeType !== Node.TEXT_NODE) {
    return 0;
  }

  const parentElement = textNode.parentElement;
  if (!parentElement) {
    return 0;
  }

  // Erstelle einen temporären Range, um Zeichenbreiten zu messen
  const range = document.createRange();
  const text = textNode.textContent || "";

  // Wenn der Text leer ist, Offset 0
  if (text.length === 0) {
    return 0;
  }

  // Versuche, die beste Übereinstimmung durch binäre Suche zu finden
  let low = 0;
  let high = text.length;
  let bestOffset = 0;
  let minDistance = Infinity;

  // Führe binäre Suche durch, um den nächstgelegenen Offset zu finden
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);

    // Setze Range auf diese Position
    range.setStart(textNode, mid);
    range.collapse(true);

    const rect = range.getClientRect();

    if (rect.width === 0 && rect.height === 0) {
      // Fallback: Schätze basierend auf Zeichenposition
      const approxChars = Math.floor(
        (clickX - parentElement.getBoundingClientRect().left) / 8,
      );
      return Math.max(0, Math.min(text.length, approxChars));
    }

    // Berechne Entfernung von Klickposition zur Mitte des Zeichens
    const charCenterX = rect.left + rect.width / 2;
    const charCenterY = rect.top + rect.height / 2;
    const distance = Math.sqrt(
      Math.pow(clickX - charCenterX, 2) + Math.pow(clickY - charCenterY, 2),
    );

    if (distance < minDistance) {
      minDistance = distance;
      bestOffset = mid;
    }

    // Entscheide, in welche Richtung zu suchen ist
    if (charCenterX < clickX) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return bestOffset;
}

// Finde ersten Textknoten in einem Baum (inklusive Kinder)
function findFirstTextNodeInTree(node) {
  if (!node) return null;

  if (node.nodeType === Node.TEXT_NODE) {
    return node;
  }

  // Durchsuche Kinder rekursiv
  for (let i = 0; i < node.childNodes.length; i++) {
    const child = node.childNodes[i];
    const textNode = findFirstTextNodeInTree(child);
    if (textNode) {
      return textNode;
    }
  }

  return null;
}

// Erweiterte readFromCursor Funktion, die cursorPosition verwendet
function readFromCursorEnhanced() {
  if (cursorPosition) {
    // Versuche, intelligenten Text ab Cursor zu extrahieren
    const text = extractTextFromCursor(
      cursorPosition.node,
      cursorPosition.offset,
    );
    if (text && text.length > 0) {
      currentSelection = text;
      // Erstelle einen Range für den extrahierten Text
      const range = findRangeForText(
        cursorPosition.node,
        cursorPosition.offset,
        text,
      );
      if (range) {
        currentRange = range.cloneRange();
      }
      read();
      return true;
    }
  }

  // Fallback zur ursprünglichen Methode
  return readFromCursor();
}

function extractTextFromCursor(startNode, startOffset) {
  let currentNode = startNode;
  let currentOffset = startOffset;
  let extractedText = "";

  // Funktion, um Text von aktueller Position bis zum Ende des Knotens zu holen
  function getTextFromCurrentPosition() {
    if (currentNode.nodeType === Node.TEXT_NODE) {
      const text = currentNode.textContent || "";
      return text.substring(currentOffset);
    }
    return "";
  }

  // Funktion, um zum nächsten Textknoten zu gehen
  function moveToNextTextNode() {
    // Versuche, zum nächsten Geschwister-Textknoten zu gehen
    let node = currentNode;
    while (node) {
      if (node.nextSibling) {
        node = node.nextSibling;
        if (node.nodeType === Node.TEXT_NODE) {
          currentNode = node;
          currentOffset = 0;
          return true;
        } else if (node.childNodes.length > 0) {
          // Gehe zum ersten Kind-Textknoten
          const textNode = findFirstTextNode(node);
          if (textNode) {
            currentNode = textNode;
            currentOffset = 0;
            return true;
          }
        }
      } else {
        // Gehe zum Eltern-Element und versuche das nächste Geschwister
        node = node.parentElement;
        if (!node) break;
      }
    }
    return false;
  }

  // Finde ersten Textknoten in einem Element
  function findFirstTextNode(element) {
    const walker = document.createTreeWalker(
      element,
      NodeFilter.SHOW_TEXT,
      null,
    );
    return walker.nextNode();
  }

  // Bestimme, ob wir in einem Block-Element sind (Paragraph, Div, etc.)
  function isBlockElement(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    const blockTags = [
      "P",
      "DIV",
      "SECTION",
      "ARTICLE",
      "LI",
      "TD",
      "BLOCKQUOTE",
      "H1",
      "H2",
      "H3",
      "H4",
      "H5",
      "H6",
    ];
    return blockTags.includes(element.tagName);
  }

  // Sammle Text, bis wir ein Block-Ende erreichen oder genug Text haben
  const maxChars = 5000; // Maximale Zeichen für eine Leseeinheit
  let charCount = 0;
  let foundParagraphEnd = false;

  while (charCount < maxChars && !foundParagraphEnd) {
    // Text von aktueller Position holen
    const chunk = getTextFromCurrentPosition();
    if (chunk) {
      extractedText += chunk;
      charCount += chunk.length;
    }

    // Prüfe, ob wir am Ende eines Blocks sind
    const parentElement = currentNode.parentElement;
    if (parentElement && isBlockElement(parentElement)) {
      // Wenn wir am Ende des Textknotens sind und das nächste Geschwister nicht existiert,
      // sind wir am Ende des Blocks
      if (currentOffset >= (currentNode.textContent?.length || 0)) {
        const nextSibling =
          currentNode.nextSibling || parentElement.nextSibling;
        if (!nextSibling) {
          foundParagraphEnd = true;
        }
      }
    }

    // Wenn wir noch nicht am Ende sind, gehe zum nächsten Textknoten
    if (!foundParagraphEnd && charCount < maxChars) {
      if (!moveToNextTextNode()) {
        break;
      }
    }
  }

  // Trimme den Text und suche nach einem guten Satzende
  extractedText = extractedText.trim();

  // Versuche, bis zum nächsten Satzende zu finden
  const sentenceEndMatch = extractedText.match(/^[^.?!]*[.?!]/);
  if (sentenceEndMatch) {
    return sentenceEndMatch[0];
  }

  // Wenn kein Satzende gefunden, nimm die ersten 2000 Zeichen oder alles
  if (extractedText.length > 2000) {
    return extractedText.substring(0, 2000);
  }

  return extractedText;
}

function findRangeForText(startNode, startOffset, text) {
  try {
    const range = document.createRange();
    range.setStart(startNode, startOffset);

    // Einfache Implementierung: Suche nach dem Text im Dokument
    // In einer vollständigen Implementierung würden wir den tatsächlichen Endpunkt finden
    const viewer = document.getElementById("viewer");
    if (!viewer) return null;

    // Temporäre Lösung: Setze Ende auf Start + Textlänge im selben Knoten
    if (startNode.nodeType === Node.TEXT_NODE) {
      const textContent = startNode.textContent || "";
      const textFromOffset = textContent.substring(startOffset);
      if (textFromOffset.startsWith(text)) {
        range.setEnd(startNode, startOffset + text.length);
        return range;
      }
    }

    return null;
  } catch (error) {
    console.error("Error finding range for text:", error);
    return null;
  }
}

// Control Panel erstellen, wenn DOM geladen ist
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    createTTSControlPanel();
    // Event Listener für Scroll und Resize hinzufügen
    window.addEventListener("scroll", updateCursorMarkerPosition);
    window.addEventListener("resize", updateCursorMarkerPosition);
  });
} else {
  createTTSControlPanel();
  // Event Listener für Scroll und Resize hinzufügen
  window.addEventListener("scroll", updateCursorMarkerPosition);
  window.addEventListener("resize", updateCursorMarkerPosition);
}
