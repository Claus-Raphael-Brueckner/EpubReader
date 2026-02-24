 const menu = document.getElementById('custom-menu');


// 1. Rechtsklick abfangen

document.addEventListener('contextmenu', (event) => {

  event.preventDefault(); // Verhindert das Standard-Menü


  // Menü positionieren und anzeigen

  menu.style.left = `${event.pageX}px`;

  menu.style.top = `${event.pageY}px`;

  menu.style.display = 'block';

});


// 2. Menü schließen bei Linksklick

document.addEventListener('click', () => {

  menu.style.display = 'none';

});


let currentSelection = "";


document.addEventListener('selectionchange', () => {

    const activeSelection = window.getSelection().toString().trim();

    

    // WICHTIG: Nur speichern, wenn der String nicht leer ist.

    // Das verhindert, dass das Kontextmenü den Wert löscht.

    if (activeSelection.length > 0) {

        currentSelection = activeSelection;

    }

});



// 

/*document.addEventListener('mousedown', (e) => {

    if (e.button === 0) {

        currentSelection = "";

    }

});*/



function read() {

    initAudio(); // Wichtig: AudioContext braucht User-Interaktion

            


    // Reset der Zeitplanung bei neuem Klick

    nextStartTime = audioContext.currentTime;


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

        // WICHTIG: Serialisiere das gesamte Objekt zu einem String

        const jsonString = JSON.stringify({ cmd: cmd, payload: payload });

        window.ipc.postMessage(jsonString);

    }

}


        const SERVER_URL = "ws://127.0.0.1:63533/ws";

        

        let socket;

        let audioContext = null;

        let nextStartTime = 0; // Zeitpunkt, wann das nächste Paket spielen soll

        const SAMPLE_RATE = 24000;


        function connect() {

            socket = new WebSocket(SERVER_URL);

            socket.binaryType = "arraybuffer";


            socket.onopen = () => {

                //statusText.innerText = "Online (Port 63533)";

                //statusText.className = "online";

                //speakBtn.disabled = false;

            };


            socket.onclose = () => {

                //statusText.innerText = "Offline - Versuche reconnect...";

                //statusText.className = "offline";

                //speakBtn.disabled = true;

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

                nextStartTime = 0;

            }

            if (audioContext.state === 'suspended') {

                audioContext.resume();

            }

        }


        function handleAudioChunk(arrayBuffer) {

            initAudio();


            // 1. PCM16 zu Float32 konvertieren

            const i16Array = new Int16Array(arrayBuffer);

            const f32Array = new Float32Array(i16Array.length);

            for (let i = 0; i < i16Array.length; i++) {

                f32Array[i] = i16Array[i] / 32768.0;

            }


            // 2. AudioBuffer erstellen

            const audioBuffer = audioContext.createBuffer(1, f32Array.length, SAMPLE_RATE);

            audioBuffer.getChannelData(0).set(f32Array);


            const source = audioContext.createBufferSource();

            source.buffer = audioBuffer;

            source.connect(audioContext.destination);


            // 3. Scheduling für lückenlose Wiedergabe

            const currentTime = audioContext.currentTime;

            

            // Wenn wir hinterherhinken oder neu starten, setzen wir die Startzeit auf "jetzt"

            if (nextStartTime < currentTime) {

                nextStartTime = currentTime + 0.05; // Kleiner Buffer (50ms) gegen Jitter

            }


            source.start(nextStartTime);

            

            // Die nächste Startzeit ist das Ende dieses Buffers

            nextStartTime += audioBuffer.duration;

        }


connect(); 
