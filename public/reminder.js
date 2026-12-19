// Daily 8pm check-in reminder (iPhone app only; no-op in a browser).
// Uses on-device local notifications, so there's no server or time-zone work:
// we schedule one reminder per day for the next two weeks and skip any day
// you've already checked in. Every visit to Today reschedules, so the window
// keeps rolling forward while the app is in use.
//
//   SevenReminder.supported            true inside the iPhone app
//   SevenReminder.isOn()               the person's choice (localStorage)
//   SevenReminder.turnOn()             asks iOS for permission, then schedules
//   SevenReminder.turnOff()
//   SevenReminder.sync(checkedInToday, partnerName)
(function () {
  if (window.SevenReminder) return;
  var Cap = window.Capacitor;
  var isNative = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());
  var LN = isNative && Cap.Plugins && Cap.Plugins.LocalNotifications;
  var KEY = "7s_reminder"; // "on" | "off" | unset (never asked)
  var HOUR = 20, DAYS = 14, BASE_ID = 7000;

  var MESSAGES = [
    "How connected do you feel to {p} today? Ten seconds to check in.",
    "Before the day ends: how are you and {p} doing?",
    "Take a breath. How close do you feel to {p} tonight?",
    "Your check-in is waiting. {p} will see it once they check in too."
  ];

  function ids() { var a = []; for (var i = 0; i < DAYS; i++) a.push({ id: BASE_ID + i }); return a; }

  function cancelAll() {
    return LN.cancel({ notifications: ids() }).catch(function () {});
  }

  function schedule(checkedInToday, partnerName) {
    var p = partnerName || "your spouse";
    var now = new Date(), list = [];
    for (var i = 0; i < DAYS; i++) {
      var at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, HOUR, 0, 0);
      if (at <= now || (i === 0 && checkedInToday)) continue;
      list.push({
        id: BASE_ID + i,
        title: "7 Seasons",
        body: MESSAGES[at.getDate() % MESSAGES.length].replace("{p}", p),
        schedule: { at: at, allowWhileIdle: true },
        extra: { url: "/today.html" }
      });
    }
    return cancelAll().then(function () { return list.length ? LN.schedule({ notifications: list }) : null; });
  }

  // Remember the last args so turnOn() can schedule without Today re-passing them.
  var last = { checkedInToday: false, partnerName: localStorage.getItem("7s_partner_name") || "" };

  window.SevenReminder = {
    supported: !!LN,
    isOn: function () { return localStorage.getItem(KEY) === "on"; },
    asked: function () { return localStorage.getItem(KEY) !== null; },
    turnOn: function () {
      if (!LN) return Promise.resolve(false);
      return LN.requestPermissions().then(function (r) {
        var ok = r && r.display === "granted";
        localStorage.setItem(KEY, ok ? "on" : "off");
        return ok ? schedule(last.checkedInToday, last.partnerName).then(function () { return true; }) : false;
      }).catch(function () { return false; });
    },
    turnOff: function () {
      localStorage.setItem(KEY, "off");
      return LN ? cancelAll() : Promise.resolve();
    },
    sync: function (checkedInToday, partnerName) {
      last = { checkedInToday: !!checkedInToday, partnerName: partnerName || last.partnerName };
      if (partnerName) localStorage.setItem("7s_partner_name", partnerName);
      if (!LN || !this.isOn()) return Promise.resolve();
      // If they turned notifications off in iOS Settings, stop treating it as on.
      var self = this;
      return LN.checkPermissions().then(function (r) {
        if (r.display !== "granted") { localStorage.setItem(KEY, "off"); return cancelAll(); }
        return schedule(last.checkedInToday, last.partnerName);
      }).catch(function () {});
    }
  };

  // Tapping the reminder opens Today, whichever page the app was left on.
  if (LN) {
    LN.addListener("localNotificationActionPerformed", function (e) {
      var url = e && e.notification && e.notification.extra && e.notification.extra.url;
      if (url && location.pathname !== url) location.href = url;
    });
  }
})();
