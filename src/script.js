const menu = document.getElementById("custom-menu");
let currentSelection = "";
let socket;
let audioContext = null;
let nextStartTime = 0;
let activeSources = []; // Speicher für aktive Audio-Nodes
let currentRange = null;
let currentFullText = "";
let metadataQueue = [];
let currentHighlight = null;
const SAMPLE_RATE = 24000;
const SERVER_URL = "ws://127.0.0.1:63533/ws";

// 1. Rechtsklick abfangen
document.addEventListener("contextmenu", (event) => {
  event.preventDefault();
  menu.style.left = `${event.pageX}px`;
  menu.style.top = `${event.pageY}px`;
  menu.style.display = "block";
});

// 2. Menü schließen bei Linksklick
document.addEventListener("click", () => {
  menu.style.display = "none";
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
  } else {
    currentRange = null;
  }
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

function highlightText(start, end, text) {
  removeHighlight();

  // Wenn kein Range gespeichert ist, verwende Textsuche im Dokument
  if (!currentRange) {
    const viewer = document.getElementById("viewer");
    if (!viewer) return;
    const walker = document.createTreeWalker(
      viewer,
      NodeFilter.SHOW_TEXT,
      null,
    );
    let offset = 0;
    let targetNode = null;
    let targetStart = 0;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const nodeText = node.textContent;
      if (offset + nodeText.length >= start) {
        targetNode = node;
        targetStart = start - offset;
        break;
      }
      offset += nodeText.length;
    }
    if (targetNode) {
      const newRange = document.createRange();
      const endOffset = Math.min(
        targetStart + (end - start),
        targetNode.textContent.length,
      );
      newRange.setStart(targetNode, targetStart);
      newRange.setEnd(targetNode, endOffset);
      currentHighlight = document.createElement("span");
      currentHighlight.className = "tts-highlight";
      newRange.surroundContents(currentHighlight);
    }
    return;
  }

  // Vereinfachte Annahme: Der Range besteht aus einem einzigen Textknoten
  // Prüfe, ob Start- und End-Container dieselben sind und Textknoten
  if (
    currentRange.startContainer === currentRange.endContainer &&
    currentRange.startContainer.nodeType === Node.TEXT_NODE
  ) {
    const node = currentRange.startContainer;
    const nodeText = node.textContent;

    // Berechne die Positionen innerhalb des gesamten Textknotens
    const rangeStart = currentRange.startOffset;
    const rangeEnd = currentRange.endOffset;
    const totalLength = rangeEnd - rangeStart;

    // Stelle sicher, dass Offsets innerhalb des ausgewählten Teils liegen
    if (start > totalLength || end > totalLength || start > end) {
      console.warn("Offsets außerhalb des ausgewählten Textteils");
      // Fallback: Markiere den gesamten Range
      currentHighlight = document.createElement("span");
      currentHighlight.className = "tts-highlight";
      currentRange.cloneRange().surroundContents(currentHighlight);
      return;
    }

    // Erstelle neue Range innerhalb desselben Textknotens
    const newRange = document.createRange();
    newRange.setStart(node, rangeStart + start);
    newRange.setEnd(node, rangeStart + end);

    currentHighlight = document.createElement("span");
    currentHighlight.className = "tts-highlight";
    newRange.surroundContents(currentHighlight);
  } else {
    // Komplexerer Fall: Range umfasst mehrere Knoten
    // Für jetzt: Markiere einfach den gesamten Range
    console.warn("Range umfasst mehrere Knoten, markiere gesamten Bereich");
    currentHighlight = document.createElement("span");
    currentHighlight.className = "tts-highlight";
    currentRange.cloneRange().surroundContents(currentHighlight);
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
}

function read() {
  initAudio();
  stopAudio(); // Lokal sofort stoppen

  const text = currentSelection;
  console.log("reading: " + text);

  // Einstellungen aktualisieren
  updateTTSSettings();

  if (text && socket.readyState === WebSocket.OPEN) {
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
  }
}

function invoke(cmd, payload = {}) {
  if (window.ipc && window.ipc.postMessage) {
    const jsonString = JSON.stringify({ cmd: cmd, payload: payload });
    window.ipc.postMessage(jsonString);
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
    updatePlayButtonState();
  };

  socket.onclose = () => {
    // Play Button deaktivieren
    updatePlayButtonState();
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
    // Highlight wird vor dem nächsten Chunk entfernt (in highlightText)
  };

  const currentTime = audioContext.currentTime;
  if (nextStartTime < currentTime) {
    nextStartTime = currentTime + 0.05;
  }

  // Vor dem Starten des Audio-Chunks: Hole Metadaten aus der Queue und markiere Text
  if (metadataQueue.length > 0) {
    const metadata = metadataQueue.shift();
    removeHighlight();
    highlightText(metadata.start_offset, metadata.end_offset, metadata.text);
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
}

.tts-control-menu.expanded {
  display: flex;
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
`;

// Globale Variablen für Einstellungen
let ttsSpeed = 1.0;
let ttsLanguage = "en";
let ttsSettings = {
  voice: "en-us",
  speed: 1.0,
  style_index: 10,
};

function updateTTSSettings() {
  ttsSettings.voice = ttsLanguage === "de" ? "de" : "en-us";
  ttsSettings.speed = ttsSpeed;
  // style_index bleibt 10 (default)

  // Einstellungen an Server senden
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
  // CSS einfügen
  const style = document.createElement("style");
  style.textContent = ttsControlCSS;
  document.head.appendChild(style);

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
  controlMenu.appendChild(speedGroup);
  controlMenu.appendChild(languageGroup);
  container.appendChild(toggleButton);
  container.appendChild(controlMenu);
  document.body.appendChild(container);

  // Event Handler
  toggleButton.addEventListener("click", (e) => {
    e.stopPropagation();
    const isExpanded = toggleButton.classList.contains("expanded");
    if (isExpanded) {
      toggleButton.classList.remove("expanded");
      controlMenu.classList.remove("expanded");
    } else {
      toggleButton.classList.add("expanded");
      controlMenu.classList.add("expanded");
    }
  });

  // Close menu when clicking outside
  document.addEventListener("click", (e) => {
    if (
      !container.contains(e.target) &&
      toggleButton.classList.contains("expanded")
    ) {
      toggleButton.classList.remove("expanded");
      controlMenu.classList.remove("expanded");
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
    if (currentSelection && currentSelection.length > 0) {
      // Auswahl abspielen
      read();
    } else {
      // Ab Cursor-Position spielen
      readFromCursor();
    }
  });

  // Play Button aktivieren/deaktivieren basierend auf Selection/Cursor
  function updatePlayButtonState() {
    const sel = window.getSelection();
    const hasSelection = sel.toString().trim().length > 0;

    // Check socket connection
    const isConnected = socket && socket.readyState === WebSocket.OPEN;

    if (!isConnected) {
      playButton.textContent = "Play selection";
      playButton.title = "Not connected to TTS server";
      playButton.disabled = true;
      return;
    }

    if (hasSelection) {
      playButton.textContent = "Play selection";
      playButton.title = `Play selected text (${sel.toString().trim().length} chars)`;
      playButton.disabled = false;
    } else {
      // Prüfe ob Cursor positioniert ist
      const hasCursor =
        sel.rangeCount > 0 && sel.getRangeAt(0).startContainer !== null;
      if (hasCursor) {
        playButton.textContent = "Play from cursor";
        playButton.title = "Play from cursor position to end of paragraph";
        playButton.disabled = false;
      } else {
        playButton.textContent = "Play selection";
        playButton.title = "No text selected or cursor positioned";
        playButton.disabled = true;
      }
    }
  }

  // Initial state
  updatePlayButtonState();

  // Selection ändert sich
  document.addEventListener("selectionchange", updatePlayButtonState);

  // Click event to detect cursor position
  document.addEventListener("click", updatePlayButtonState);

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

// Control Panel erstellen, wenn DOM geladen ist
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    createTTSControlPanel();
  });
} else {
  createTTSControlPanel();
}
