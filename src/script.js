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
      }),
    );
    console.log("Anfrage gesendet:", text);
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
  };

  socket.onclose = () => {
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
