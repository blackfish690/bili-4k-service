const params = new URLSearchParams(location.search);
const mpd = params.get("mpd");
const start = parseFloat(params.get("t") || "0");
const video = document.getElementById("v");
const player = dashjs.MediaPlayer().create();
player.initialize(video, mpd, true);
if (start >= 1) {
  video.addEventListener("loadedmetadata", () => { video.currentTime = start; }, { once: true });
}
