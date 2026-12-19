// Shared by every page. Load it in <head>, before the page's own scripts.
// - Sends people without a valid session to the sign-in page (401).
// - Shows the subscription sheet when the server says the couple hasn't
//   subscribed yet (402), and runs Apple In-App Purchase in the iPhone app.
// - Asks accounts made before the Terms existed to agree to them once.
// - Keeps the localStorage IDs the older pages read in step with the session.
(function () {
  var PUBLIC_PAGES = /^\/(|index\.html|login\.html|reset\.html|privacy\.html|terms\.html|support\.html)$/;
  var isPublicPage = PUBLIC_PAGES.test(location.pathname);
  var Cap = window.Capacitor;
  var isNative = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());
  var Purchases = function () { return isNative && Cap.Plugins && Cap.Plugins.NativePurchases; };

  var realFetch = window.fetch.bind(window);
  var redirecting = false;
  window.fetch = function (input, init) {
    return realFetch(input, init).then(function (res) {
      var url = typeof input === "string" ? input : (input && input.url) || "";
      if (url.indexOf("/api/") !== -1 && !/\/api\/auth\/(login|register|me|forgot|reset)/.test(url)) {
        if (res.status === 401 && !isPublicPage && !redirecting) {
          redirecting = true;
          clearIds();
          location.href = "/login.html";
        } else if (res.status === 402) {
          showPaywall();
        }
      }
      return res;
    });
  };

  function clearIds() {
    ["7s_individual_id", "7s_couple_id", "7s_name", "7s_track"].forEach(function (k) { localStorage.removeItem(k); });
  }

  var me = null;
  window.SevenSession = {
    ready: isPublicPage ? Promise.resolve(null) : realFetch("/api/auth/me").then(function (r) {
      if (r.status === 401) { clearIds(); location.href = "/login.html"; return null; }
      return r.json();
    }).then(function (data) {
      if (!data) return null;
      me = data;
      // Older pages identify the person from localStorage: make it match the session.
      if (localStorage.getItem("7s_individual_id") !== data.individual_id) {
        localStorage.setItem("7s_individual_id", data.individual_id);
        localStorage.setItem("7s_couple_id", data.couple_id);
        localStorage.setItem("7s_name", data.name);
        location.reload();
        return data;
      }
      if (!data.terms_ok) onBody(showConsent);
      if (isNative && !data.premium_source) syncPurchases(false);
      return data;
    }).catch(function () { return null; }),
    showPaywall: function () { showPaywall(); },
    restore: function () { return syncPurchases(true); },
    manage: function () { var P = Purchases(); return P ? P.manageSubscriptions() : Promise.resolve(); },
    isNative: isNative
  };

  function onBody(fn) { if (document.body) fn(); else document.addEventListener("DOMContentLoaded", fn); }

  // ── Styles shared by the consent and paywall sheets ──
  var css = "" +
    ".s7-ov{position:fixed;inset:0;background:rgba(28,43,58,.55);z-index:2000;display:flex;align-items:flex-end;justify-content:center}" +
    ".s7-card{background:#FAF8F4;width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:1.6rem 1.4rem calc(1.4rem + env(safe-area-inset-bottom));font-family:Inter,-apple-system,sans-serif;color:#2A2A2A;max-height:92vh;overflow-y:auto}" +
    "@media(min-width:600px){.s7-ov{align-items:center}.s7-card{border-radius:20px}}" +
    ".s7-card h2{font:600 1.7rem 'Cormorant Garamond',Georgia,serif;color:#1C2B3A;margin:0 0 .4rem}" +
    ".s7-card p{font-size:.9rem;line-height:1.55;color:#4a4a4a;margin:0 0 .8rem}" +
    ".s7-card ul{margin:0 0 1rem 1.1rem;padding:0;font-size:.88rem;line-height:1.5;color:#4a4a4a}" +
    ".s7-card a{color:#1C2B3A}" +
    ".s7-btn{display:block;width:100%;padding:.95rem;border:none;border-radius:12px;background:#1C2B3A;color:#fff;font:500 1rem Inter,sans-serif;cursor:pointer;margin-top:.6rem}" +
    ".s7-btn[disabled]{opacity:.5}" +
    ".s7-btn.alt{background:none;color:#1C2B3A;border:1px solid #E0D9D0}" +
    ".s7-price{font:600 2.2rem 'Cormorant Garamond',Georgia,serif;color:#C4963A;margin:.3rem 0 .1rem}" +
    ".s7-fine{font-size:.74rem!important;color:#8C8178!important;line-height:1.45!important}" +
    ".s7-err{color:#A0453A;font-size:.85rem;margin:.4rem 0;display:none}" +
    ".s7-check{display:flex;gap:.6rem;align-items:flex-start;font-size:.85rem;line-height:1.45;margin:.6rem 0}" +
    ".s7-check input{margin-top:.2rem;width:18px;height:18px;flex:none}";
  function addCss() {
    if (document.getElementById("s7-session-css")) return;
    var s = document.createElement("style"); s.id = "s7-session-css"; s.textContent = css; document.head.appendChild(s);
  }

  // ── Consent for accounts created before the Terms ──
  function showConsent() {
    if (document.getElementById("s7-consent")) return;
    addCss();
    var ov = document.createElement("div");
    ov.className = "s7-ov"; ov.id = "s7-consent";
    ov.innerHTML = '<div class="s7-card" role="dialog" aria-modal="true" aria-label="Before you continue">' +
      '<h2>Before you continue</h2>' +
      window.SevenLegal.summaryHtml +
      '<label class="s7-check"><input type="checkbox" id="s7-consent-box"><span>' + window.SevenLegal.checkboxHtml + '</span></label>' +
      '<div class="s7-err" id="s7-consent-err"></div>' +
      '<button class="s7-btn" id="s7-consent-ok" disabled>Agree and continue</button></div>';
    document.body.appendChild(ov);
    var box = ov.querySelector("#s7-consent-box"), ok = ov.querySelector("#s7-consent-ok");
    box.addEventListener("change", function () { ok.disabled = !box.checked; });
    ok.addEventListener("click", function () {
      ok.disabled = true;
      realFetch("/api/account/accept-terms", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accept_terms: true }) })
        .then(function (r) { if (!r.ok) throw new Error(); ov.remove(); })
        .catch(function () { ok.disabled = false; var e = ov.querySelector("#s7-consent-err"); e.textContent = "Couldn't save that. Please try again."; e.style.display = "block"; });
    });
  }

  // ── Subscription ──
  function productId() { return (me && me.product_id) || "com.sidneystewart.sevenseasons.monthly"; }

  // Sends every StoreKit transaction the device knows about to the server,
  // which verifies Apple's signature and unlocks the couple.
  function syncPurchases(userAsked) {
    var P = Purchases();
    if (!P) return Promise.resolve(null);
    var start = userAsked ? Promise.resolve(P.restorePurchases()).catch(function () {}) : Promise.resolve();
    return start.then(function () { return P.getPurchases({ productType: "subs" }); })
      .then(function (r) {
        var jws = ((r && r.purchases) || []).map(function (t) { return t.jwsRepresentation; }).filter(Boolean);
        if (!jws.length) return { premium: false, applied: 0 };
        return realFetch("/api/iap/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ transactions: jws }) })
          .then(function (res) { return res.json(); });
      })
      .catch(function () { return null; });
  }

  var paywallOpen = false;
  function showPaywall() {
    if (paywallOpen) return;
    paywallOpen = true;
    onBody(function () {
      addCss();
      var ov = document.createElement("div");
      ov.className = "s7-ov"; ov.id = "s7-paywall";
      var terms = '<a href="/terms.html">Terms of Use</a> · <a href="/privacy.html">Privacy Policy</a>';
      ov.innerHTML = '<div class="s7-card" role="dialog" aria-modal="true" aria-label="Subscribe to 7 Seasons">' +
        '<h2>Keep going together</h2>' +
        '<p>Your first discovery conversation is free. Subscribe to continue the rest of discovery, your Marriage Report, the daily check-in, Work it out, Big Decisions and everything else in 7 Seasons.</p>' +
        '<p><strong>One subscription covers both of you.</strong></p>' +
        (isNative
          ? '<div class="s7-price" id="s7-price">$0.99</div><p style="margin-top:0">per month</p>' +
            '<div class="s7-err" id="s7-pay-err"></div>' +
            '<button class="s7-btn" id="s7-buy">Subscribe</button>' +
            '<button class="s7-btn alt" id="s7-restore">Restore purchases</button>' +
            '<p class="s7-fine" style="margin-top:1rem">7 Seasons Monthly renews automatically each month at the price shown until you cancel. Payment is charged to your Apple Account when you confirm. Cancel at least 24 hours before the period ends in Settings › your name › Subscriptions. ' + terms + '</p>'
          : '<p>Subscriptions are available in the 7 Seasons app for iPhone and iPad. Once either of you subscribes there, this account unlocks everywhere, including here.</p>' +
            '<p class="s7-fine">' + terms + '</p>') +
        '<button class="s7-btn alt" id="s7-close">Not now</button>' +
        '<p class="s7-fine" style="text-align:center;margin-top:.8rem"><a href="/account.html">Account &amp; sign out</a></p></div>';
      document.body.appendChild(ov);
      var err = ov.querySelector("#s7-pay-err");
      function fail(msg) { if (err) { err.textContent = msg; err.style.display = "block"; } }
      function done(result) {
        if (result && result.premium) { location.reload(); return true; }
        return false;
      }
      ov.querySelector("#s7-close").addEventListener("click", function () {
        paywallOpen = false; ov.remove();
      });
      if (!isNative) return;
      var P = Purchases();
      if (P) {
        P.getProducts({ productIdentifiers: [productId()], productType: "subs" }).then(function (r) {
          var p = r && r.products && r.products[0];
          if (p && p.priceString) ov.querySelector("#s7-price").textContent = p.priceString;
        }).catch(function () {});
      }
      var buy = ov.querySelector("#s7-buy"), restore = ov.querySelector("#s7-restore");
      buy.addEventListener("click", function () {
        if (!P) return fail("Purchases aren't available on this device.");
        buy.disabled = true; buy.textContent = "Opening the App Store…";
        P.purchaseProduct({ productIdentifier: productId(), productType: "subs", appAccountToken: me && me.individual_id })
          .then(function () { return syncPurchases(false); })
          .then(function (r) { if (!done(r)) fail("Your purchase went through, but we couldn't confirm it yet. Tap Restore purchases in a moment."); })
          .catch(function (e) {
            var m = (e && (e.message || e.code)) || "";
            if (!/cancel/i.test(m)) fail("The purchase didn't go through. Please try again.");
          })
          .then(function () { buy.disabled = false; buy.textContent = "Subscribe"; });
      });
      restore.addEventListener("click", function () {
        restore.disabled = true; restore.textContent = "Checking…";
        syncPurchases(true).then(function (r) {
          if (!done(r)) fail("We didn't find an active 7 Seasons subscription for this Apple Account.");
        }).then(function () { restore.disabled = false; restore.textContent = "Restore purchases"; });
      });
    });
  }

  // Signup and consent wording, shared with index.html.
  window.SevenLegal = {
    summaryHtml:
      '<p>Please read this before you begin:</p><ul>' +
      '<li><strong>Seven is an AI, not a counselor.</strong> 7 Seasons offers guidance and reflection. It is not therapy, counseling, pastoral care, or medical, legal or financial advice, and it doesn’t replace a licensed professional.</li>' +
      '<li><strong>Not for emergencies or abuse.</strong> If anyone is in danger, call 911. For the National Domestic Violence Hotline, call 1-800-799-7233 or text START to 88788. For a mental-health crisis, call or text 988.</li>' +
      '<li><strong>AI can be wrong.</strong> Its insights and reports may be inaccurate or incomplete. You and your spouse are responsible for the decisions you make.</li>' +
      '<li><strong>Your words are processed by AI.</strong> What you write is sent to Anthropic (the maker of Claude) to generate Seven’s replies and your reports. It isn’t used to train their models. Insights you choose to share, joint sessions and your Marriage Report are visible to your spouse.</li>' +
      '<li>You must be 18 or older.</li></ul>',
    checkboxHtml:
      'I’m 18 or older, I understand the points above, and I agree to the <a href="/terms.html" target="_blank">Terms of Use</a> and <a href="/privacy.html" target="_blank">Privacy Policy</a>, including sending my answers to Anthropic’s AI.'
  };
})();
