// Tasker JavaScript action for the "TextNow Archive" profile (Event: Notification, owner TextNow).
// Posts the notification to the archive; anything that fails waits in %TnQueue for the next run.
var URL = "https://textnow-archive.louietyj.workers.dev/ingest/notification";
var TOKEN = "__INGEST_TOKEN__";
var title = local("evtprm2") || "";
var text = local("evtprm3") || "";
var skip = /^(incoming call|missed call|ongoing call|calling|voicemail)/i.test(title + " " + text)
  || /unread message/i.test(text);
var queue = [];
try { queue = JSON.parse(global("TnQueue") || "[]"); } catch (e) { queue = []; }
if (!skip && title && text) queue.push({ title: title, text: text, posted_at: Date.now() });
var left = [];
for (var i = 0; i < queue.length; i++) {
  try {
    var x = new XMLHttpRequest();
    x.open("POST", URL, false);
    x.setRequestHeader("Authorization", "Bearer " + TOKEN);
    x.setRequestHeader("Content-Type", "application/json");
    x.send(JSON.stringify(queue[i]));
    if (x.status < 200 || x.status >= 300) left.push(queue[i]);
  } catch (e) {
    left.push(queue[i]);
  }
}
setGlobal("TnQueue", JSON.stringify(left.slice(-500)));
