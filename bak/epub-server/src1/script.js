const menu = document.getElementById('custom-menu');

// 1. Rechtsklick abfangen
document.addEventListener('contextmenu', (event) => {
  //event.preventDefault(); // Verhindert das Standard-Menü

  // Menü positionieren und anzeigen
  menu.style.left = `${event.pageX}px`;
  menu.style.top = `${event.pageY}px`;
  menu.style.display = 'block';
});

// 2. Menü schließen bei Linksklick
document.addEventListener('click', () => {
  menu.style.display = 'none';
});

function read() {
	invoke("read");
  //alert("Funktion wurde aufgerufen!");
}

function invoke(cmd, payload = {}) {
    if (window.ipc && window.ipc.postMessage) {
        // WICHTIG: Serialisiere das gesamte Objekt zu einem String
        const jsonString = JSON.stringify({ cmd: cmd, payload: payload });
        window.ipc.postMessage(jsonString);
    }
}

