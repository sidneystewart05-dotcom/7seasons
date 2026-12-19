# 7 Seasons — App Store submission checklist

No credentials in this file: the repo is public.

## Identity
- Bundle ID: `com.sidneystewart.sevenseasons` (Xcode scheme `SevenSeasons`, team 6GEAT8V35P)
- Version 1.0 (build 1), iPhone + iPad (`TARGETED_DEVICE_FAMILY = 1,2`), iOS 15+
- Build with **release** Xcode (`DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`); beta-built uploads are rejected.

## Subscription
- Subscription group: **7 Seasons**
- Product: `com.sidneystewart.sevenseasons.monthly`, auto-renewable, 1 month, **$0.99** (USD base, auto-equalized)
- Display name "7 Seasons Monthly"; description "Full access for you and your spouse"
- One subscription per couple. Either spouse buys; the server unlocks both (`couples.premium_*`).
- The first discovery conversation (domain 0) is free; every other API needs the subscription (HTTP 402 → paywall sheet in `public/session.js`).
- Couples that existed before the paywall shipped are comped (`premium_comp`). Comp anyone else by hand:
  `UPDATE couples SET premium_comp = TRUE WHERE id = '...'`
- App Store Server Notifications V2 URL (production + sandbox):
  `https://7seasons-production-fd66.up.railway.app/api/iap/apple-notifications`
- Requires the **Paid Apps Agreement**, banking and tax forms in App Store Connect › Business.

## Railway env (service `7seasons`, project powerful-balance)
`NODE_ENV=production`, `JWT_SECRET`, `ANTHROPIC_API_KEY`, `DATABASE_URL`,
`SUPPORT_EMAIL=7seasons@truestorge.com`, `APP_URL`, `RESEND_API_KEY` (send-only key for mail.kinhq.app),
`FROM_EMAIL="7 Seasons <noreply@mail.kinhq.app>"`. Optional: `IAP_PRODUCT_ID`, `IOS_BUNDLE_ID`.

## URLs
- Privacy Policy: `/privacy.html` · Terms of Use (EULA): `/terms.html` · Support: `/support.html`
- Put the Terms link in the App Store description too (Apple requires it for subscriptions).

## Listing draft
- Name: **7 Seasons – Marriage Guide** (fallback if "7 Seasons" is taken)
- Subtitle: Grow closer, season by season
- Category: Lifestyle (secondary: Health & Fitness)
- Age rating: 17+ is not needed; answer "Mature/Suggestive Themes: Infrequent/Mild" (marriage and intimacy discussed). Not a medical app.
- Keywords: marriage,couples,relationship,spouse,premarital,engaged,counseling,christian,communication,conflict

Description (first lines):
> 7 Seasons is a private guide for married and engaged couples. Each of you talks with Seven, an AI guide, about your story, your family, money, faith, conflict and intimacy. Then 7 Seasons shows you how your marriage is likely to grow through seven seasons, with a daily check-in, a calm way to work through arguments, and help with big decisions.
>
> Seven is an AI, not a counselor or therapist, and isn't for emergencies.
> Your first discovery conversation is free. 7 Seasons Monthly ($0.99/month) covers both spouses and renews monthly until cancelled.
> Terms: https://7seasons-production-fd66.up.railway.app/terms.html

## App Privacy answers
Data linked to the user, used for App Functionality only, no tracking:
- Contact Info › Name, Email Address
- User Content › Other User Content (conversations, check-ins, answers)
- Identifiers › User ID
- Purchases › Purchase History
- Diagnostics: none collected by the app (server logs only)
Third-party AI: disclosed in-app at signup (consent checkbox) per guideline 5.1.2(i).

## App Review notes
- Demo couple: both spouses have completed discovery, the Final Interview and the Marriage Report, and the couple is comped. Give the reviewer the spouse logins privately in App Store Connect (not here).
- To see the paywall, create a new account: the first discovery conversation is free, then the subscription sheet appears. Restore Purchases is on the sheet and under More › Account.
- Account deletion: More › Account › Delete account.
- Seven is an AI (Anthropic Claude). Users agree to that at signup; crisis numbers (911, DV hotline, 988) are shown at signup, in Work it out, and in Support.

## Before each submission
- [ ] Demo couple still logs in and is comped
- [ ] Sandbox purchase + restore work on a device (Settings › App Store › Sandbox Account)
- [ ] iPhone 6.9" and iPad 13" screenshots
- [ ] China mainland availability off; answer China/AIGC forms if prompted
