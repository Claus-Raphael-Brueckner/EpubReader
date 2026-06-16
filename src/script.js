// === CONSTANTS ===
const WS_URL = "ws://127.0.0.1:63533/ws";
const SAMPLE_RATE = 24000;

// === STATE ===
let socket        = null;
let audioCtx      = null;
let nextStartTime  = 0;
let activeSources  = [];
let metadataQueue  = [];
let highlightTimers = [];
let endCheckTimer  = null;

let isPlaying  = false;
let isPaused   = false;
let waitingForFirstChunk = false;
let sessionId  = 0;
let isContinuous    = false;
let continuousText  = "";
let spokenLength    = 0;
let resumeOffset    = 0;
let highlightSearchOffset = 0; // position in flat DOM text to start next search from

let currentHighlight = null;
let currentSelection = "";
let currentRange     = null;
let cursorPosition   = null;
let cursorMarker     = null;

let ttsSettings = {
  voice: "en-us",
  speed: 1.0,
  style_index: 10,
  language: "en",
};

// === WEBSOCKET ===
function connect() {
  socket = new WebSocket(WS_URL);
  socket.binaryType = "arraybuffer";

  socket.onopen  = () => { sendSettings(); updateUI(); };
  socket.onclose = () => { updateUI(); setTimeout(connect, 2000); };
  socket.onmessage = (event) => {
    if (event.data instanceof ArrayBuffer) {
      onAudioChunk(event.data);
    } else {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "text_chunk" && isPlaying && !isPaused
            && msg.session_id === sessionId) {
          // First matching text_chunk confirms the new session has started;
          // audio arriving before this belonged to the old session.
          waitingForFirstChunk = false;
          metadataQueue.push(msg);
        }
      } catch (e) {}
    }
  };
}

// === AUDIO ===
function ensureAudioCtx() {
  if (!audioCtx) audioCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
  if (audioCtx.state === "suspended") audioCtx.resume();
}

function onAudioChunk(buffer) {
  if (!isPlaying || isPaused || waitingForFirstChunk) return;

  ensureAudioCtx();

  const i16 = new Int16Array(buffer);
  const f32 = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768.0;

  const audioBuf = audioCtx.createBuffer(1, f32.length, SAMPLE_RATE);
  audioBuf.getChannelData(0).set(f32);

  const source = audioCtx.createBufferSource();
  source.buffer = audioBuf;
  source.connect(audioCtx.destination);

  const now = audioCtx.currentTime;
  if (nextStartTime < now) nextStartTime = now + 0.05;

  // Fire highlight when this buffer actually starts playing, not when it arrives
  if (metadataQueue.length > 0) {
    const meta = metadataQueue.shift();
    const snap = sessionId;
    const delay = Math.max(0, (nextStartTime - now) * 1000);
    const t = setTimeout(() => {
      if (!isPlaying || isPaused || sessionId !== snap) return;
      spokenLength = resumeOffset + (meta.end_offset ?? (spokenLength - resumeOffset + meta.text.length));
      highlight(meta.text);
    }, delay);
    highlightTimers.push(t);
  }

  source.start(nextStartTime);
  nextStartTime += audioBuf.duration;

  activeSources.push(source);
  source.onended = () => {
    activeSources = activeSources.filter(s => s !== source);
    if (activeSources.length === 0) scheduleEndCheck();
  };
}

function scheduleEndCheck() {
  clearTimeout(endCheckTimer);
  endCheckTimer = setTimeout(() => {
    if (activeSources.length === 0 && isPlaying) onPlaybackEnded();
  }, 500);
}

function onPlaybackEnded() {
  clearTimeout(endCheckTimer);
  highlightTimers.forEach(t => clearTimeout(t));
  highlightTimers = [];
  isPlaying = isPaused = isContinuous = waitingForFirstChunk = false;
  continuousText = "";
  spokenLength = resumeOffset = 0;
  currentSelection = "";
  removeHighlight();
  updateUI();
}

function stopAudio() {
  clearTimeout(endCheckTimer);
  highlightTimers.forEach(t => clearTimeout(t));
  highlightTimers = [];
  activeSources.forEach(s => { s.onended = null; try { s.stop(); s.disconnect(); } catch(e) {} });
  activeSources = [];
  metadataQueue = [];
  nextStartTime = 0;
  waitingForFirstChunk = false;
  highlightSearchOffset = 0;
  removeHighlight();
}

// === TTS COMMANDS ===
function send(obj) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(obj));
}

function sendSettings() {
  send({ type: "UPDATE_SETTINGS", settings: ttsSettings });
}

function sendSpeak(text) {
  sessionId++;
  waitingForFirstChunk = true;
  send({ type: "STOP" });
  send({ type: "SPEAK", session_id: sessionId, content: text, settings: ttsSettings });
}

// === PLAYBACK ===
function playSelection() {
  if (!currentSelection) return;
  stopAudio();
  isPlaying = true; isPaused = false; isContinuous = false;
  spokenLength = resumeOffset = 0;
  ensureAudioCtx();
  sendSpeak(currentSelection);
  updateUI();
}

function playContinuous() {
  if (!cursorPosition) return;
  const text = extractTextFromCursor(cursorPosition.node, cursorPosition.offset);
  if (!text) return;
  continuousText = text;
  spokenLength = resumeOffset = 0;
  stopAudio();
  isPlaying = true; isPaused = false; isContinuous = true;
  ensureAudioCtx();
  sendSpeak(text);
  updateUI();
}

function pause() {
  if (!isPlaying || isPaused) return;
  isPaused = true;
  audioCtx?.suspend();
  if (isContinuous) send({ type: "STOP" });
  updateUI();
}

function resume() {
  if (!isPlaying || !isPaused) return;
  isPaused = false;
  audioCtx?.resume();
  if (isContinuous && continuousText) {
    const remaining = continuousText.substring(spokenLength);
    if (remaining.trim()) {
      stopAudio();
      resumeOffset = spokenLength;
      isPlaying = true;
      sendSpeak(remaining);
    } else {
      onPlaybackEnded();
      return;
    }
  }
  updateUI();
}

function stop() {
  stopAudio();
  send({ type: "STOP" });
  isPlaying = isPaused = isContinuous = false;
  continuousText = "";
  spokenLength = resumeOffset = 0;
  currentSelection = "";
  updateUI();
}

// === HIGHLIGHTING ===
function highlight(text) {
  removeHighlight();
  if (!text?.trim()) return;
  const viewer = document.getElementById("viewer");
  if (!viewer) return;

  // Build a flat text map across ALL text nodes so we can find text that
  // spans inline elements (em, strong, span, …) which live in separate nodes.
  const walker = document.createTreeWalker(viewer, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let fullText = "";
  while (walker.nextNode()) {
    nodes.push({ node: walker.currentNode, start: fullText.length });
    fullText += walker.currentNode.textContent;
  }

  // Search from the last highlight position to avoid matching earlier duplicates.
  let idx = fullText.indexOf(text, highlightSearchOffset);
  if (idx === -1) idx = fullText.indexOf(text); // wrap-around fallback
  if (idx === -1) return;
  highlightSearchOffset = idx + text.length;

  const end = idx + text.length;
  let startNode, startOffset, endNode, endOffset;
  for (const { node, start } of nodes) {
    const nodeEnd = start + node.textContent.length;
    if (!startNode && idx < nodeEnd) { startNode = node; startOffset = idx - start; }
    if (startNode && end <= nodeEnd) { endNode   = node; endOffset   = end - start; break; }
  }
  if (!startNode || !endNode) return;

  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);

  // CSS Custom Highlight API: zero DOM modification, works across element boundaries.
  // window.CSS is used to avoid conflict with the local CSS template-literal variable.
  if (window.CSS?.highlights) {
    window.CSS.highlights.set("tts-active", new Highlight(range));
    try {
      const rect = range.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > window.innerHeight)
        startNode.parentElement?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (_) {}
    return;
  }

  // Fallback for browsers without CSS Custom Highlight API.
  try {
    currentHighlight = document.createElement("span");
    currentHighlight.className = "tts-highlight";
    range.surroundContents(currentHighlight);
    currentHighlight.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (_) {
    currentHighlight = null;
  }
}

function removeHighlight() {
  if (window.CSS?.highlights) window.CSS.highlights.delete("tts-active");
  if (!currentHighlight?.parentNode) { currentHighlight = null; return; }
  const parent = currentHighlight.parentNode;
  while (currentHighlight.firstChild) parent.insertBefore(currentHighlight.firstChild, currentHighlight);
  parent.removeChild(currentHighlight);
  parent.normalize();
  currentHighlight = null;
}

// === CURSOR ===
function setCursor(event) {
  const viewer = document.getElementById("viewer");
  if (!viewer?.contains(event.target)) {
    cursorPosition = null;
    hideCursorMarker();
    updateUI();
    return;
  }

  let pos = null;
  if (document.caretPositionFromPoint) {
    const cp = document.caretPositionFromPoint(event.clientX, event.clientY);
    if (cp) pos = { node: cp.offsetNode, offset: cp.offset };
  } else if (document.caretRangeFromPoint) {
    const r = document.caretRangeFromPoint(event.clientX, event.clientY);
    if (r) pos = { node: r.startContainer, offset: r.startOffset };
  }

  cursorPosition = pos;
  if (pos) showCursorMarker(pos.node, pos.offset);
  else hideCursorMarker();
  updateUI();
}

function showCursorMarker(node, offset) {
  if (!cursorMarker) return;
  try {
    const range = document.createRange();
    range.setStart(node, offset);
    range.collapse(true);
    const rect = range.getBoundingClientRect();
    cursorMarker.style.left   = `${rect.left + window.scrollX}px`;
    cursorMarker.style.top    = `${rect.top + window.scrollY}px`;
    cursorMarker.style.height = `${rect.height || 20}px`;
    cursorMarker.style.display = "block";
  } catch(e) { hideCursorMarker(); }
}

function hideCursorMarker() {
  if (cursorMarker) cursorMarker.style.display = "none";
}

// === TEXT EXTRACTION ===
function extractTextFromCursor(startNode, startOffset) {
  let text = startNode.nodeType === Node.TEXT_NODE
    ? startNode.textContent.substring(startOffset)
    : "";
  let node = nextTextNode(startNode);
  while (node) { text += node.textContent; node = nextTextNode(node); }
  return text.trim();
}

function nextTextNode(node) {
  if (node.nextSibling) return firstTextNode(node.nextSibling);
  let parent = node.parentNode;
  while (parent && parent !== document.body) {
    if (parent.nextSibling) return firstTextNode(parent.nextSibling);
    parent = parent.parentNode;
  }
  return null;
}

function firstTextNode(node) {
  if (node.nodeType === Node.TEXT_NODE) return node;
  return document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode();
}

// === UI ===
function updateUI() {
  const connected    = socket?.readyState === WebSocket.OPEN;
  const hasSelection = currentSelection.length > 0;
  const hasCursor    = cursorPosition !== null;

  const playBtn  = document.querySelector(".tts-play-btn");
  const pauseBtn = document.querySelector(".tts-pause-btn");
  const stopBtn  = document.querySelector(".tts-stop-btn");

  if (playBtn) {
    playBtn.disabled    = !connected || (!hasSelection && !hasCursor);
    playBtn.textContent = (hasCursor && !hasSelection) ? "Play from cursor" : "Play selection";
  }
  if (pauseBtn) {
    pauseBtn.disabled    = !isPlaying;
    pauseBtn.textContent = isPaused ? "Resume" : "Pause";
  }
  if (stopBtn) stopBtn.disabled = !isPlaying;
}

// === CSS ===
const CSS = `
.tts-panel {
  position: fixed; top: 0; left: 50%; transform: translateX(-50%);
  z-index: 10001; font-family: sans-serif; font-size: 14px;
}
.tts-toggle {
  display: flex; align-items: center; gap: 8px;
  background: #007bff; color: white; border: none;
  border-radius: 0 0 8px 8px; padding: 8px 16px;
  cursor: pointer; box-shadow: 0 2px 5px rgba(0,0,0,0.2);
}
.tts-toggle:hover { background: #0056b3; }
.tts-menu {
  background: white; border-radius: 0 0 8px 8px;
  box-shadow: 0 4px 10px rgba(0,0,0,0.15);
  padding: 16px; display: none; flex-direction: column;
  gap: 12px; min-width: 250px;
}
.tts-menu.open { display: flex; }
.tts-group { display: flex; flex-direction: column; gap: 6px; }
.tts-group label { font-weight: bold; color: #333; }
.tts-row { display: flex; gap: 8px; }
.tts-play-btn {
  background: #28a745; color: white; border: none;
  border-radius: 4px; padding: 10px 16px; cursor: pointer;
  font-weight: bold; width: 100%;
}
.tts-play-btn:hover:not(:disabled) { background: #218838; }
.tts-pause-btn {
  background: #ffc107; color: #212529; border: none;
  border-radius: 4px; padding: 10px 16px; cursor: pointer;
  font-weight: bold; flex: 1;
}
.tts-pause-btn:hover:not(:disabled) { background: #e0a800; }
.tts-stop-btn {
  background: #dc3545; color: white; border: none;
  border-radius: 4px; padding: 10px 16px; cursor: pointer;
  font-weight: bold; flex: 1;
}
.tts-stop-btn:hover:not(:disabled) { background: #c82333; }
.tts-play-btn:disabled, .tts-pause-btn:disabled, .tts-stop-btn:disabled {
  background: #6c757d; cursor: not-allowed;
}
.tts-open-btn {
  background: #6f42c1; color: white; border: none;
  border-radius: 4px; padding: 10px 16px; cursor: pointer;
  font-weight: bold; width: 100%;
}
.tts-open-btn:hover { background: #5a32a3; }
.tts-group select, .tts-group input[type=range] { width: 100%; }
.tts-highlight { background: rgba(255, 200, 0, 0.4); border-radius: 2px; }
::highlight(tts-active) { background-color: rgba(255, 200, 0, 0.4); }
.cursor-marker {
  position: absolute; width: 2px; height: 1.2em;
  background: #007bff; animation: tts-blink 1s infinite;
  pointer-events: none; z-index: 10000;
}
@keyframes tts-blink { 0%,50%{opacity:1} 51%,100%{opacity:0} }
.tts-context-menu {
  position: absolute; z-index: 10000;
  background: white; border: 1px solid #ccc;
  box-shadow: 2px 2px 5px rgba(0,0,0,0.2); display: none;
}
.tts-context-menu ul { list-style: none; margin: 0; padding: 5px; }
.tts-context-menu li { cursor: pointer; padding: 5px 10px; }
.tts-context-menu li:hover { background: #f0f0f0; }
`;

// === PANEL ===
function buildPanel() {
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);

  cursorMarker = document.createElement("div");
  cursorMarker.className = "cursor-marker";
  cursorMarker.style.display = "none";
  document.body.appendChild(cursorMarker);

  const ctxMenu = document.createElement("div");
  ctxMenu.className = "tts-context-menu";
  ctxMenu.innerHTML = `<ul><li class="ctx-read">Vorlesen</li></ul>`;
  document.body.appendChild(ctxMenu);

  const panel = document.createElement("div");
  panel.className = "tts-panel";
  panel.innerHTML = `
    <button class="tts-toggle"><span class="arrow">▼</span> TTS Controls</button>
    <div class="tts-menu">
      <button class="tts-play-btn" disabled>Play selection</button>
      <div class="tts-row">
        <button class="tts-pause-btn" disabled>Pause</button>
        <button class="tts-stop-btn" disabled>Stop</button>
      </div>
      <div class="tts-group">
        <label>Speed: <span class="speed-label">1.0×</span></label>
        <input type="range" class="speed-slider" min="0.5" max="2.0" step="0.1" value="1.0">
      </div>
      <div class="tts-group">
        <label>Language:</label>
        <select class="lang-select">
          <option value="en">English</option>
          <option value="de">German</option>
        </select>
      </div>
      <button class="tts-open-btn">Open eBook</button>
      <input type="file" class="file-input" accept=".epub" style="display:none">
    </div>
  `;
  document.body.appendChild(panel);

  const toggle   = panel.querySelector(".tts-toggle");
  const menu     = panel.querySelector(".tts-menu");
  const playBtn  = panel.querySelector(".tts-play-btn");
  const pauseBtn = panel.querySelector(".tts-pause-btn");
  const stopBtn  = panel.querySelector(".tts-stop-btn");
  const speedSlider = panel.querySelector(".speed-slider");
  const speedLabel  = panel.querySelector(".speed-label");
  const langSelect  = panel.querySelector(".lang-select");
  const openBtn     = panel.querySelector(".tts-open-btn");
  const fileInput   = panel.querySelector(".file-input");

  // Prevent text deselection when interacting with the panel
  panel.addEventListener("mousedown", (e) => {
    if (["SELECT", "INPUT", "TEXTAREA"].includes(e.target.tagName)) return;
    e.preventDefault();
    const sel = window.getSelection();
    if (sel.rangeCount > 0 && sel.toString().trim()) {
      const saved = sel.getRangeAt(0).cloneRange();
      const savedText = sel.toString().trim();
      requestAnimationFrame(() => {
        const s = window.getSelection();
        if (!s.toString().trim()) {
          s.removeAllRanges();
          s.addRange(saved);
          currentSelection = savedText;
          currentRange = saved;
          updateUI();
        }
      });
    }
  });

  toggle.addEventListener("click", () => {
    menu.classList.toggle("open");
    toggle.querySelector(".arrow").textContent = menu.classList.contains("open") ? "▲" : "▼";
  });

  playBtn.addEventListener("click", () => {
    if (currentSelection) playSelection();
    else if (cursorPosition) playContinuous();
  });

  pauseBtn.addEventListener("click", () => { if (isPaused) resume(); else pause(); });
  stopBtn.addEventListener("click", stop);

  speedSlider.addEventListener("input", () => {
    ttsSettings.speed = parseFloat(speedSlider.value);
    speedLabel.textContent = `${ttsSettings.speed.toFixed(1)}×`;
    sendSettings();
  });

  langSelect.addEventListener("change", () => {
    ttsSettings.language = langSelect.value;
    ttsSettings.voice    = langSelect.value === "de" ? "de" : "en-us";
    sendSettings();
  });

  openBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", (e) => {
    if (e.target.files[0]) loadEpub(e.target.files[0]);
  });

  // Context menu — save selection at right-click time before browser can clear it
  let ctxMenuSelection = "";
  document.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    ctxMenuSelection = window.getSelection().toString().trim() || currentSelection;
    ctxMenu.style.left    = `${e.pageX}px`;
    ctxMenu.style.top     = `${e.pageY}px`;
    ctxMenu.style.display = "block";
  });

  ctxMenu.querySelector(".ctx-read").addEventListener("click", () => {
    ctxMenu.style.display = "none";
    const text = ctxMenuSelection;
    ctxMenuSelection = "";
    if (text) { currentSelection = text; playSelection(); }
  });

  document.addEventListener("click", (e) => {
    if (ctxMenu.contains(e.target)) return;
    ctxMenu.style.display = "none";
    if (!panel.contains(e.target)) setCursor(e);
  });

  // Selection tracking
  document.addEventListener("selectionchange", () => {
    const sel  = window.getSelection();
    const text = sel.toString().trim();
    if (text) {
      currentSelection = text;
      currentRange     = sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
      cursorPosition   = null;
      hideCursorMarker();
    } else {
      currentSelection = "";
      currentRange     = null;
    }
    updateUI();
  });

  window.addEventListener("scroll", () => {
    if (cursorPosition) showCursorMarker(cursorPosition.node, cursorPosition.offset);
  });
}

// === EPUB LOADING ===
function loadEpub(file) {
  const btn = document.querySelector(".tts-open-btn");
  btn.textContent = "Loading...";
  btn.disabled = true;

  const reader = new FileReader();
  reader.onload = (e) => {
    const bytes = new Uint8Array(e.target.result);
    const CHUNK = 8192;
    let binary = "";
    for (let i = 0; i < bytes.length; i += CHUNK)
      binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));

    fetch("/load-epub", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: file.name, content: btoa(binary) }),
    })
      .then(r => r.json())
      .then(data => {
        if (data.success) window.location.reload();
        else {
          alert(`Fehler beim Laden: ${file.name}`);
          btn.textContent = "Open eBook";
          btn.disabled = false;
        }
      })
      .catch(() => {
        alert("Fehler beim Laden der EPUB-Datei");
        btn.textContent = "Open eBook";
        btn.disabled = false;
      });
  };
  reader.readAsArrayBuffer(file);
}

// === INIT ===
connect();
buildPanel();
