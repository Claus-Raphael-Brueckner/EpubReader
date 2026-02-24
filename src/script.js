const menu = document.getElementById('custom-menu');
let currentSelection = "";
let socket;
let audioContext = null;
let nextStartTime = 0;
let activeSources = []; // Speicher für aktive Audio-Nodes
const SAMPLE_RATE = 24000;
const SERVER_URL = "ws://127.0.0.1:63533/ws";

// 1. Rechtsklick abfangen
document.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    menu.style.left = `${event.pageX}px`;
    menu.style.top = `${event.pageY}px`;
    menu.style.display = 'block';
});

// 2. Menü schließen bei Linksklick
document.addEventListener('click', () => {
    menu.style.display = 'none';
});

document.addEventListener('selectionchange', () => {
    const activeSelection = window.getSelection().toString().trim();
    if (activeSelection.length > 0) {
        currentSelection = activeSelection;
    }
});

function stopAudio() {
    // Stoppe alle aktuell geplanten/laufenden Audio-Buffer
    activeSources.forEach(source => {
        try {
            source.stop();
            source.disconnect();
        } catch (e) {
            // Ignorieren, falls Source bereits gestoppt war
        }
    });
    activeSources = [];
    nextStartTime = 0;
    
    if (audioContext && audioContext.state !== 'closed') {
        // Optional: Kurzes Suspend/Resume um den Audio-Graph zu resetten
        audioContext.resume();
    }
}

function read() {
    initAudio();
    stopAudio(); // Lokal sofort stoppen

    const text = currentSelection;
    console.log("reading: " + text);

    if (text && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
            type: "STOP",
        }));
        socket.send(JSON.stringify({
            type: "SPEAK",
            content: text
        }));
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
        if (event.data instanceof ArrayBuffer) {
            handleAudioChunk(event.data);
        }
    };
}

function initAudio() {
    if (!audioContext) {
        audioContext = new (window.AudioContext || window.webkitAudioContext)({
            sampleRate: SAMPLE_RATE
        });
    }
    if (audioContext.state === 'suspended') {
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

    const audioBuffer = audioContext.createBuffer(1, f32Array.length, SAMPLE_RATE);
    audioBuffer.getChannelData(0).set(f32Array);

    const source = audioContext.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(audioContext.destination);

    // Event-Handler zum Aufräumen, wenn das Stück fertig gespielt hat
    source.onended = () => {
        activeSources = activeSources.filter(s => s !== source);
    };

    const currentTime = audioContext.currentTime;
    if (nextStartTime < currentTime) {
        nextStartTime = currentTime + 0.05;
    }

    source.start(nextStartTime);
    activeSources.push(source); // Node registrieren
    
    nextStartTime += audioBuffer.duration;
}

// Initialisierung
connect();
