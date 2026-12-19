// Voice input for the iPhone app. The app's web view (WKWebView) doesn't
// reliably support the browser's webkitSpeechRecognition: the mic button shows
// but nothing happens. Inside the app this replaces window.SpeechRecognition
// with a stand-in built on Apple's native speech recognizer
// (@capacitor-community/speech-recognition), so the pages' existing mic code
// (onboarding, Final Interview, Big Decisions, premarital) works unchanged.
// In a normal browser it does nothing.
//
// Load it in <head>, before the page's own scripts.
(function () {
  var Cap = window.Capacitor;
  var isNative = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());
  var Native = isNative && Cap.Plugins && Cap.Plugins.SpeechRecognition;
  if (!Native) return;

  var active = null;       // the NativeRecognition currently listening
  var listenersReady = null;
  var quickFails = 0;

  function ensureListeners() {
    if (listenersReady) return listenersReady;
    listenersReady = Promise.all([
      Native.addListener("partialResults", function (d) {
        if (active) active._partial((d && d.matches && d.matches[0]) || "");
      }),
      Native.addListener("listeningState", function (d) {
        if (!active) return;
        if (d.status === "started") active._started();
        else active._stopped();
      })
    ]);
    return listenersReady;
  }

  function settingsHelp() {
    alert("7 Seasons needs the microphone and speech recognition to hear you.\n\nTurn them on in iPhone Settings → 7 Seasons, then try again.");
  }

  function NativeRecognition() {
    this.lang = "en-US";
    this.continuous = true;
    this.interimResults = true;
    this.onstart = this.onresult = this.onend = this.onerror = null;
    this._ended = true;
  }

  NativeRecognition.prototype._fire = function (name, ev) {
    var fn = this["on" + name];
    if (typeof fn === "function") { try { fn.call(this, ev || {}); } catch (e) { console.error(e); } }
  };

  NativeRecognition.prototype._started = function () {
    if (this._didStart) return;
    this._didStart = true;
    this._startedAt = Date.now();
    this._fire("start");
  };

  NativeRecognition.prototype._partial = function (text) {
    this._text = text;
    // Same shape the pages read: Array.from(e.results).map(r => r[0].transcript)
    this._fire("result", { results: [[{ transcript: text }]], resultIndex: 0 });
    if (this._stopping) this._scheduleEnd(350); // a final result after stop(): wait a moment for more
  };

  NativeRecognition.prototype._stopped = function () {
    if (this._ended) return;
    if (this._stopping) { this._scheduleEnd(350); return; }
    // Apple ended the session on its own (silence limit, error). The pages
    // restart on onend while the mic should stay on; stop a tight loop if the
    // recognizer keeps failing immediately.
    var quick = !this._text && Date.now() - (this._startedAt || 0) < 1500;
    quickFails = quick ? quickFails + 1 : 0;
    if (quickFails >= 3) { quickFails = 0; this._fire("error", { error: "service-not-allowed" }); }
    this._end();
  };

  NativeRecognition.prototype._scheduleEnd = function (ms) {
    var self = this;
    clearTimeout(this._endTimer);
    this._endTimer = setTimeout(function () { self._end(); }, ms);
  };

  NativeRecognition.prototype._end = function () {
    if (this._ended) return;
    this._ended = true;
    clearTimeout(this._endTimer);
    clearTimeout(this._capTimer);
    if (active === this) active = null;
    this._fire("end");
  };

  NativeRecognition.prototype.start = function () {
    if (!this._ended) throw new Error("InvalidStateError: recognition already started");
    var self = this;
    this._ended = false; this._stopping = false; this._didStart = false; this._text = "";
    active = this;
    try { window.speechSynthesis && speechSynthesis.cancel(); } catch (e) {}

    ensureListeners()
      .then(function () { return Native.checkPermissions(); })
      .then(function (p) { return p.speechRecognition === "granted" ? p : Native.requestPermissions(); })
      .then(function (p) {
        if (self._ended) return;
        if (p.speechRecognition !== "granted") {
          self._fire("error", { error: "not-allowed" });
          self._end();
          settingsHelp();
          return;
        }
        return Native.start({ language: self.lang || "en-US", partialResults: true, popup: false });
      })
      .catch(function (err) {
        var msg = String((err && err.message) || err || "");
        var denied = /permission|denied/i.test(msg);
        self._fire("error", { error: denied ? "not-allowed" : "audio-capture", message: msg });
        self._end();
        if (denied) settingsHelp();
      });
  };

  NativeRecognition.prototype.stop = function () {
    if (this._ended) return;
    var self = this;
    this._stopping = true;
    Native.stop().catch(function () {});
    // Wait briefly for Apple's final transcript, but never hang.
    this._capTimer = setTimeout(function () { self._end(); }, 1500);
  };

  NativeRecognition.prototype.abort = function () {
    if (this._ended) return;
    Native.stop().catch(function () {});
    this._end();
  };

  window.SpeechRecognition = NativeRecognition;
  window.webkitSpeechRecognition = NativeRecognition;
})();
