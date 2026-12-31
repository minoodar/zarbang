/* Zarbang public localisation and appearance layer. Shared by index.html and coming-soon.html.
   Dependency-free, no inline style writes (strict CSP), Persian is the default markup language and English is the
   complete alternative. The admin-selected appearance is fetched from the public API; a visitor's explicit choice
   lives in a first-party cookie and always wins over the admin default. Any API failure keeps safe defaults. */
(function () {
  'use strict';

  var COOKIE_NAME = 'zarbang_lang';
  var COOKIE_MAX_AGE = 31536000;
  var LOAD_TIMEOUT = 3500;
  var LANGUAGES = ['fa', 'en'];
  var DEFAULTS = { defaultLanguage: 'fa', persianFont: 'vazirmatn', englishFont: 'inter' };
  var ALLOWED = {
    defaultLanguage: LANGUAGES,
    persianFont: ['vazirmatn', 'estedad'],
    englishFont: ['inter', 'manrope']
  };

  var MESSAGES = {
    en: {
      'meta.homeTitle': 'Zarbang — Objects in Orbit',
      'meta.homeDescription': 'A quiet collection of 3D-printed objects, offered through participation auctions.',
      'meta.noticeTitle': 'Zarbang — A quiet collection is being prepared',
      'meta.noticeDescription': 'Zarbang is preparing a small, curated collection of printed objects. Listings, entries and accounts stay closed until the owner opens them.',
      'common.skip': 'Skip to content',
      'language.group': 'Language',
      'brand.name': 'Zarbang',
      'landing.aria': 'Zarbang — explore objects',
      'landing.linksAria': 'Zarbang links',
      'landing.scroll': 'SCROLL TO EXPLORE',
      'landing.statusAria': 'Zarbang — collection status',
      'visitor.regionLabel': 'Visitor statistics',
      'visitor.toggleInit': 'Online visitors: —. Expand visitor statistics',
      'visitor.onlineHidden': 'online visitors',
      'visitor.loading': 'Loading visitor statistics…',
      'visitor.active': 'Approx. active visitors',
      'visitor.unique': 'Unique visitors (last 365 days)',
      'visitor.unavailable': 'Visitor statistics are unavailable.',
      'visitor.toggle': 'Online visitors: {count}. {action}',
      'visitor.expand': 'Expand visitor statistics',
      'visitor.collapse': 'Collapse visitor statistics',
      'service.voidGalaxy': 'Void Galaxy',
      'service.chromeExtension': 'Chrome extension',
      'terms.link': 'Terms of Service',
      'notice.indexEyebrow': 'ZARBANG · IN PREPARATION',
      'notice.eyebrow': 'IN PREPARATION',
      'notice.title': 'A quiet collection is being prepared',
      'notice.description': 'Zarbang is a small, curated home for printed objects and original artwork, offered through participation auctions. Each piece is documented, priced and scheduled before it is listed, and the first auction opens when that work is finished.',
      'notice.note1': 'A curated set of objects, not an open marketplace.',
      'notice.note2': 'Participation auctions run against published rules.',
      'notice.note3': 'Nothing is listed until its details are complete.',
      'notice.status': 'Entries, accounts and payments are not open yet. They stay closed until the owner opens them.',
      'notice.linksAria': 'Available while Zarbang is preparing',
      // The notice labels its owner entry separately because footer.admin is the published landing's wording.
      'notice.ownerPreview': 'Owner Preview',
      // Kept apart from the owner entry on purpose: this one opens the visitor's public site, the other the login.
      'notice.liveSite': 'Live Site View',
      'notice.tag': 'OBJECTS IN ORBIT',
      'notice.orbit1': 'ORBIT · 01',
      'notice.orbit2': 'ORBIT · 02',
      'notice.orbit3': 'ORBIT · 03',
      'products.eyebrow': 'A SMALL COLLECTION',
      'products.title': 'Objects in orbit',
      'products.description': 'Three considered forms, shown here as clearly marked fictional samples.',
      'products.joinCta': 'Join the auction',
      'join.eyebrow': 'PARTICIPATION',
      'join.title': 'Join the auction',
      'join.description': 'Entries open soon. This form is a preview only; it will not send or save information.',
      'join.name': 'Name',
      'join.email': 'Email',
      'join.phone': 'Phone (optional)',
      'join.address': 'Postal address',
      'join.contactLegend': 'Preferred contact method',
      'join.contactEmail': 'Email',
      'join.contactPhone': 'Phone',
      'join.messageInitial': 'Entries open soon. Nothing entered here is sent or stored.',
      'join.invalidMessage': 'Please correct the highlighted fields. No information has been sent or saved.',
      'join.previewMessage': 'Entries open soon. This preview does not send or save your information.',
      'join.submit': 'Check preview form',
      'how.eyebrow': 'THE PROCESS',
      'how.title': 'How it works',
      'how.step1Number': '01',
      'how.step1Title': 'Explore',
      'how.step1Body': 'Discover a small collection of objects.',
      'how.step2Number': '02',
      'how.step2Title': 'Enter',
      'how.step2Body': 'When entries open, review the details and submit an entry.',
      'how.step3Number': '03',
      'how.step3Title': 'Wait',
      'how.step3Body': 'Follow the published auction schedule.',
      'how.step4Number': '04',
      'how.step4Title': 'Continue',
      'how.step4Body': 'Further participation details will be provided by the owner.',
      'footer.infoAria': 'Information',
      'footer.how': 'How it works',
      'footer.rules': 'Rules',
      'footer.terms': 'Terms of Service',
      'footer.privacy': 'Privacy',
      'footer.refunds': 'Refunds',
      'footer.contact': 'Contact',
      'footer.contactPhone': 'Landline',
      'footer.contactMobile': 'Mobile',
      'footer.contactAddress': 'Address',
      'footer.otherAria': 'Other Zarbang links',
      'footer.account': 'Account',
      'footer.admin': 'Admin access',
      'footer.note': 'Quietly made. Carefully considered.',
      'footer.placeholderText': 'Placeholder for the owner to complete.',
      'product.sampleLabel': 'FICTIONAL SAMPLE',
      'product.auctionLabel': 'AUCTION OBJECT',
      'product.artSampleLabel': 'FICTIONAL SAMPLE · NOT OPEN',
      'product.artAuctionLabel': 'AUCTION OBJECT',
      'product.ariaSample': ', fictional sample, not open',
      'product.ariaStatus': ', {status}',
      'status.notOpen': 'NOT OPEN',
      'status.ended': 'ENDED',
      'status.open': 'LISTED · ENTRIES OPEN SOON',
      'status.notScheduled': 'Not scheduled',
      'card.basePrice': 'Base price',
      'card.entryFee': 'Entry fee',
      'card.view': 'View {name}{status}',
      'card.viewDetails': 'View details ↗',
      'catalog.empty': 'No objects are listed right now.',
      'detail.status': 'Status',
      'detail.basePrice': 'Base price',
      'detail.entryFee': 'Entry fee',
      'detail.opens': 'Opens',
      'detail.closes': 'Closes',
      'detail.sampleStatus': 'Fictional sample · entries not open',
      'detail.sampleNote': 'This fictional sample is not a live auction. No countdown is shown.',
      'detail.connectedNote': 'The entry and payment flow is not connected yet. Entries open soon.',
      'detail.localCheckout': 'Start local test checkout',
      'detail.localFinePrint': 'Local simulator only · no real payment or personal data.',
      'detail.entriesSoon': 'Entries open soon',
      'detail.back': '← Back to objects',
      'detail.costsTitle': 'What taking part costs',
      'detail.entryFeeNote': 'Non-refundable and never deducted from the hammer price.',
      'detail.deposit': 'Refundable deposit',
      'detail.depositNote': 'Returned if you do not win, and credited to the winner the owner confirms.',
      'detail.buyerFee': 'Buyer fee',
      'detail.buyerFeePercent': '{rate}% of the hammer price',
      'detail.buyerFeeNote': 'Added to the invoice. Never refunded.',
      'detail.shipping': 'Shipping',
      'detail.shippingEstimate': 'estimate, confirmed before invoicing',
      'detail.shippingArranged': 'Arranged by the owner',
      'detail.shippingBuyer': 'Paid by the buyer.',
      'detail.shippingSeller': 'Paid by the seller.',
      'detail.payableNow': 'Payable to enter',
      'detail.payableNowNote': 'The entry fee plus the refundable deposit. The hammer price is not part of it.',
      'detail.decisionNote': 'The highest bid alone does not decide a winner. When the auction closes the owner reviews the proposal and makes the final decision.',
      'currency.toman': 'Toman',
      'payment.creating': 'Creating a local test order…',
      'payment.orderPrefix': 'Test order ',
      'payment.simulateSuccess': 'Simulate success',
      'payment.simulateFailure': 'Simulate failure',
      'payment.unavailable': 'Local simulator unavailable. No payment was made.',
      'payment.resultPrefix': 'Local test result: ',
      'payment.reference': ' · reference ',
      'payment.verifyFailed': 'Test verification failed. No real payment was made.'
    },
    fa: {
      'meta.homeTitle': 'زربانگ — اشیا در مدار',
      'meta.homeDescription': 'مجموعه‌ای آرام از اشیای چاپ سه‌بعدی، ارائه‌شده از طریق مزایده‌های مشارکتی.',
      'meta.noticeTitle': 'زربانگ — مجموعه‌ای آرام در حال آماده‌سازی است',
      'meta.noticeDescription': 'زربانگ در حال آماده‌سازی مجموعه‌ای کوچک و گزیده از اشیای چاپی است. فهرست‌ها، ثبت‌نام‌ها و حساب‌های کاربری تا زمانی که مالک آن‌ها را باز کند بسته می‌مانند.',
      'common.skip': 'رفتن به محتوا',
      'language.group': 'زبان',
      'brand.name': 'زربانگ',
      'landing.aria': 'زربانگ — کاوش اشیا',
      'landing.linksAria': 'پیوندهای زربانگ',
      'landing.scroll': 'برای کاوش پایین بروید',
      'landing.statusAria': 'زربانگ — وضعیت مجموعه',
      'visitor.regionLabel': 'آمار بازدیدکنندگان',
      'visitor.toggleInit': 'بازدیدکنندگان آنلاین: —. گسترش آمار بازدیدکنندگان',
      'visitor.onlineHidden': 'بازدیدکنندگان آنلاین',
      'visitor.loading': 'در حال بارگذاری آمار بازدیدکنندگان…',
      'visitor.active': 'بازدیدکنندگان فعال تقریبی',
      'visitor.unique': 'بازدیدکنندگان یکتا (۳۶۵ روز گذشته)',
      'visitor.unavailable': 'آمار بازدیدکنندگان در دسترس نیست.',
      'visitor.toggle': 'بازدیدکنندگان آنلاین: {count}. {action}',
      'visitor.expand': 'گسترش آمار بازدیدکنندگان',
      'visitor.collapse': 'بستن آمار بازدیدکنندگان',
      'service.voidGalaxy': 'Void Galaxy',
      'service.chromeExtension': 'افزونهٔ Chrome',
      'terms.link': 'قوانین و شرایط',
      'notice.indexEyebrow': 'زربانگ · در حال آماده‌سازی',
      'notice.eyebrow': 'در حال آماده‌سازی',
      'notice.title': 'مجموعه‌ای آرام در حال آماده‌سازی است',
      'notice.description': 'زربانگ خانه‌ای کوچک و گزیده برای اشیای چاپی و آثار هنری اصلی است که از طریق مزایده‌های مشارکتی ارائه می‌شوند. هر اثر پیش از فهرست‌شدن مستند، قیمت‌گذاری و زمان‌بندی می‌شود و نخستین مزایده پس از پایان این کارها آغاز می‌شود.',
      'notice.note1': 'مجموعه‌ای گزیده از اشیا، نه یک بازارگاه باز.',
      'notice.note2': 'مزایده‌های مشارکتی بر اساس قوانین منتشرشده برگزار می‌شوند.',
      'notice.note3': 'هیچ چیزی تا تکمیل جزئیاتش فهرست نمی‌شود.',
      'notice.status': 'ثبت‌نام، حساب‌های کاربری و پرداخت‌ها هنوز باز نشده‌اند. این بخش‌ها تا زمانی که مالک آن‌ها را باز کند بسته می‌مانند.',
      'notice.linksAria': 'در دسترس در زمان آماده‌سازی زربانگ',
      'notice.ownerPreview': 'نمایش ویژه مدیر',
      'notice.liveSite': 'نمایش زندهٔ سایت',
      'notice.tag': 'اشیایی در مدار',
      'notice.orbit1': 'مدار · ۰۱',
      'notice.orbit2': 'مدار · ۰۲',
      'notice.orbit3': 'مدار · ۰۳',
      'products.eyebrow': 'مجموعه‌ای کوچک',
      'products.title': 'اشیایی در مدار',
      'products.description': 'سه شکل سنجیده که اینجا به‌عنوان نمونه‌های خیالی و به‌روشنی مشخص‌شده نمایش داده می‌شوند.',
      'products.joinCta': 'پیوستن به مزایده',
      'join.eyebrow': 'مشارکت',
      'join.title': 'پیوستن به مزایده',
      'join.description': 'ثبت‌نام به‌زودی باز می‌شود. این فرم فقط پیش‌نمایش است و اطلاعاتی ارسال یا ذخیره نمی‌کند.',
      'join.name': 'نام',
      'join.email': 'رایانامه',
      'join.phone': 'تلفن (اختیاری)',
      'join.address': 'نشانی پستی',
      'join.contactLegend': 'روش تماس ترجیحی',
      'join.contactEmail': 'رایانامه',
      'join.contactPhone': 'تلفن',
      'join.messageInitial': 'ثبت‌نام به‌زودی باز می‌شود. هیچ‌یک از اطلاعات واردشده اینجا ارسال یا ذخیره نمی‌شود.',
      'join.invalidMessage': 'لطفاً فیلدهای مشخص‌شده را اصلاح کنید. هیچ اطلاعاتی ارسال یا ذخیره نشده است.',
      'join.previewMessage': 'ثبت‌نام به‌زودی باز می‌شود. این پیش‌نمایش اطلاعات شما را ارسال یا ذخیره نمی‌کند.',
      'join.submit': 'بررسی فرم پیش‌نمایش',
      'how.eyebrow': 'فرآیند',
      'how.title': 'چگونه کار می‌کند',
      'how.step1Number': '۰۱',
      'how.step1Title': 'کاوش',
      'how.step1Body': 'مجموعه‌ای کوچک از اشیا را کشف کنید.',
      'how.step2Number': '۰۲',
      'how.step2Title': 'ورود',
      'how.step2Body': 'وقتی ثبت‌نام باز شد، جزئیات را بررسی کنید و درخواست شرکت ثبت کنید.',
      'how.step3Number': '۰۳',
      'how.step3Title': 'انتظار',
      'how.step3Body': 'زمان‌بندی منتشرشدهٔ مزایده را دنبال کنید.',
      'how.step4Number': '۰۴',
      'how.step4Title': 'ادامه',
      'how.step4Body': 'جزئیات بیشتر مشارکت را مالک ارائه خواهد کرد.',
      'footer.infoAria': 'اطلاعات',
      'footer.how': 'چگونه کار می‌کند',
      'footer.rules': 'قوانین',
      'footer.terms': 'قوانین و شرایط',
      'footer.privacy': 'حریم خصوصی',
      'footer.refunds': 'بازپرداخت‌ها',
      'footer.contact': 'تماس',
      'footer.contactPhone': 'تلفن ثابت',
      'footer.contactMobile': 'تلفن همراه',
      'footer.contactAddress': 'نشانی',
      'footer.otherAria': 'سایر پیوندهای زربانگ',
      'footer.account': 'حساب کاربری',
      'footer.admin': 'دسترسی مدیر',
      'footer.note': 'آرام ساخته شده. با دقت اندیشیده شده.',
      'footer.placeholderText': 'متن این بخش را مالک تکمیل خواهد کرد.',
      'product.sampleLabel': 'نمونهٔ خیالی',
      'product.auctionLabel': 'شیء مزایده',
      'product.artSampleLabel': 'نمونهٔ خیالی · باز نشده',
      'product.artAuctionLabel': 'شیء مزایده',
      'product.ariaSample': '، نمونهٔ خیالی، باز نشده',
      'product.ariaStatus': '، {status}',
      'status.notOpen': 'باز نشده',
      'status.ended': 'پایان‌یافته',
      'status.open': 'فهرست‌شده · ثبت‌نام به‌زودی',
      'status.notScheduled': 'زمان‌بندی نشده',
      'card.basePrice': 'قیمت پایه',
      'card.entryFee': 'هزینهٔ شرکت',
      'card.view': 'مشاهدهٔ {name}{status}',
      'card.viewDetails': 'مشاهدهٔ جزئیات ↗',
      'catalog.empty': 'در حال حاضر هیچ شیئی فهرست نشده است.',
      'detail.status': 'وضعیت',
      'detail.basePrice': 'قیمت پایه',
      'detail.entryFee': 'هزینهٔ شرکت',
      'detail.opens': 'بازگشایی',
      'detail.closes': 'بسته‌شدن',
      'detail.sampleStatus': 'نمونهٔ خیالی · ثبت‌نام باز نیست',
      'detail.sampleNote': 'این نمونهٔ خیالی یک مزایدهٔ واقعی نیست. شمارش معکوسی نمایش داده نمی‌شود.',
      'detail.connectedNote': 'جریان ثبت‌نام و پرداخت هنوز متصل نشده است. ثبت‌نام به‌زودی باز می‌شود.',
      'detail.localCheckout': 'شروع پرداخت آزمایشی محلی',
      'detail.localFinePrint': 'فقط شبیه‌ساز محلی · بدون پرداخت واقعی یا دادهٔ شخصی.',
      'detail.entriesSoon': 'ثبت‌نام به‌زودی باز می‌شود',
      'detail.back': '→ بازگشت به اشیا',
      'detail.costsTitle': 'هزینهٔ شرکت در این مزایده',
      'detail.entryFeeNote': 'غیرقابل بازگشت و هرگز از قیمت پایانی کسر نمی‌شود.',
      'detail.deposit': 'سپردهٔ قابل بازگشت',
      'detail.depositNote': 'اگر برنده نشوید بازگردانده می‌شود و به برندهٔ تأییدشده توسط مالک تخصیص می‌یابد.',
      'detail.buyerFee': 'کارمزد خریدار',
      'detail.buyerFeePercent': '{rate}٪ از قیمت پایانی',
      'detail.buyerFeeNote': 'به فاکتور افزوده می‌شود و قابل بازگشت نیست.',
      'detail.shipping': 'ارسال',
      'detail.shippingEstimate': 'برآورد، پیش از صدور فاکتور قطعی می‌شود',
      'detail.shippingArranged': 'هماهنگی با مالک',
      'detail.shippingBuyer': 'بر عهدهٔ خریدار.',
      'detail.shippingSeller': 'بر عهدهٔ فروشنده.',
      'detail.payableNow': 'مبلغ ورود به مزایده',
      'detail.payableNowNote': 'هزینهٔ شرکت به‌همراه سپردهٔ قابل بازگشت. قیمت پایانی بخشی از آن نیست.',
      'detail.decisionNote': 'بالاترین پیشنهاد به‌تنهایی برندهٔ قطعی را مشخص نمی‌کند. پس از بسته‌شدن مزایده، مالک پیشنهاد را بررسی و تصمیم نهایی را می‌گیرد.',
      'currency.toman': 'تومان',
      'payment.creating': 'در حال ساخت سفارش آزمایشی محلی…',
      'payment.orderPrefix': 'سفارش آزمایشی ',
      'payment.simulateSuccess': 'شبیه‌سازی موفقیت',
      'payment.simulateFailure': 'شبیه‌سازی شکست',
      'payment.unavailable': 'شبیه‌ساز محلی در دسترس نیست. هیچ پرداختی انجام نشد.',
      'payment.resultPrefix': 'نتیجهٔ آزمایش محلی: ',
      'payment.reference': ' · شناسهٔ مرجع ',
      'payment.verifyFailed': 'تأیید آزمایشی ناموفق بود. هیچ پرداخت واقعی انجام نشد.'
    }
  };

  var listeners = [];
  var appearance = {
    defaultLanguage: DEFAULTS.defaultLanguage,
    persianFont: DEFAULTS.persianFont,
    englishFont: DEFAULTS.englishFont
  };
  // Owner-authored copy, keyed by language. An empty map is the normal state of a site that has never used the
  // content panel, and it means "show the shipped text", so this layer can only ever replace copy, never remove it.
  var content = { fa: {}, en: {} };
  var visitorPreference = readPreference();
  var language = visitorPreference || appearance.defaultLanguage;
  var resolveReady;
  var ready = new Promise(function (resolve) { resolveReady = resolve; });

  function isAllowed(field, value) {
    return typeof value === 'string' && ALLOWED[field].indexOf(value) !== -1;
  }

  function copyAppearance() {
    return {
      defaultLanguage: appearance.defaultLanguage,
      persianFont: appearance.persianFont,
      englishFont: appearance.englishFont
    };
  }

  function normalizeAppearance(source) {
    var input = source && typeof source === 'object' ? source : {};
    return {
      defaultLanguage: isAllowed('defaultLanguage', input.defaultLanguage) ? input.defaultLanguage : DEFAULTS.defaultLanguage,
      persianFont: isAllowed('persianFont', input.persianFont) ? input.persianFont : DEFAULTS.persianFont,
      englishFont: isAllowed('englishFont', input.englishFont) ? input.englishFont : DEFAULTS.englishFont
    };
  }

  function readPreference() {
    if (typeof document === 'undefined' || !document.cookie) return null;
    var parts = String(document.cookie).split(';');
    for (var i = 0; i < parts.length; i += 1) {
      var item = parts[i].replace(/^\s+|\s+$/g, '');
      var equals = item.indexOf('=');
      if (equals === -1) continue;
      if (item.slice(0, equals) !== COOKIE_NAME) continue;
      var value = item.slice(equals + 1);
      try { value = decodeURIComponent(value); } catch (_) { continue; }
      if (LANGUAGES.indexOf(value) !== -1) return value;
    }
    return null;
  }

  function writePreference(value) {
    if (typeof document === 'undefined') return;
    var secure = typeof window !== 'undefined' && window.location && window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = COOKIE_NAME + '=' + encodeURIComponent(value) + '; Path=/; Max-Age=' + COOKIE_MAX_AGE + '; SameSite=Lax' + secure;
  }

  function translate(key, vars) {
    var pack = MESSAGES[language] || MESSAGES.en;
    var overrides = content[language];
    var stored = overrides ? overrides[key] : null;
    var text = typeof stored === 'string' && stored ? stored
      : (Object.prototype.hasOwnProperty.call(pack, key) ? pack[key] : MESSAGES.en[key]);
    if (typeof text !== 'string') return key;
    if (!vars) return text;
    return text.replace(/\{(\w+)\}/g, function (match, name) {
      return Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match;
    });
  }

  function applyStatic() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    var textNodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < textNodes.length; i += 1) {
      var textKey = textNodes[i].getAttribute('data-i18n');
      if (textKey) textNodes[i].textContent = translate(textKey);
    }
    var ariaNodes = document.querySelectorAll('[data-i18n-aria-label]');
    for (var j = 0; j < ariaNodes.length; j += 1) {
      var ariaKey = ariaNodes[j].getAttribute('data-i18n-aria-label');
      if (ariaKey) ariaNodes[j].setAttribute('aria-label', translate(ariaKey));
    }
    var contentNodes = document.querySelectorAll('[data-i18n-content]');
    for (var k = 0; k < contentNodes.length; k += 1) {
      var contentKey = contentNodes[k].getAttribute('data-i18n-content');
      if (contentKey) contentNodes[k].setAttribute('content', translate(contentKey));
    }
    var titleNodes = document.querySelectorAll('[data-i18n-title]');
    for (var m = 0; m < titleNodes.length; m += 1) {
      var titleKey = titleNodes[m].getAttribute('data-i18n-title');
      if (titleKey) titleNodes[m].setAttribute('title', translate(titleKey));
    }
  }

  function applyDocument() {
    if (typeof document === 'undefined') return;
    var root = document.documentElement;
    if (root && typeof root.setAttribute === 'function') {
      root.setAttribute('lang', language);
      root.setAttribute('dir', language === 'fa' ? 'rtl' : 'ltr');
      root.setAttribute('data-lang', language);
      root.setAttribute('data-font-fa', appearance.persianFont);
      root.setAttribute('data-font-en', appearance.englishFont);
    }
  }

  function syncSwitches() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    var switches = document.querySelectorAll('[data-lang-switch]');
    for (var i = 0; i < switches.length; i += 1) {
      var code = switches[i].getAttribute('data-lang-switch');
      var active = code === language;
      switches[i].setAttribute('aria-pressed', active ? 'true' : 'false');
      if (switches[i].classList) {
        if (active) switches[i].classList.add('is-active');
        else switches[i].classList.remove('is-active');
      }
    }
  }

  function notify() {
    for (var i = 0; i < listeners.length; i += 1) {
      try { listeners[i](language); } catch (_) { /* Keep every listener independent. */ }
    }
  }

  function apply(shouldNotify) {
    applyDocument();
    applyStatic();
    syncSwitches();
    if (shouldNotify) notify();
  }

  function bindSwitches() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    var switches = document.querySelectorAll('[data-lang-switch]');
    for (var i = 0; i < switches.length; i += 1) {
      (function (button) {
        if (!button.addEventListener) return;
        button.addEventListener('click', function (event) {
          if (event && event.preventDefault) event.preventDefault();
          setLanguage(button.getAttribute('data-lang-switch'));
        });
      }(switches[i]));
    }
  }

  function setLanguage(value) {
    if (LANGUAGES.indexOf(value) === -1) return language;
    var changed = value !== language;
    language = value;
    visitorPreference = value;
    writePreference(value);
    apply(changed);
    return language;
  }

  function apiUrl(endpoint) {
    if (typeof window === 'undefined') return '';
    var configured = window.ZARBANG_API_BASE;
    if (configured) return String(configured).replace(/\/$/, '') + endpoint;
    if (window.location && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
      return window.location.protocol + '//' + window.location.hostname + ':8787' + endpoint;
    }
    return '';
  }

  function appearanceUrl() { return apiUrl('/api/public/appearance'); }

  function loadAppearance() {
    if (typeof window === 'undefined' || window.location.protocol === 'file:' || typeof window.fetch !== 'function') return Promise.resolve();
    var endpoint = appearanceUrl();
    if (!endpoint) return Promise.resolve();
    return new Promise(function (resolve) {
      var settled = false;
      var controller = typeof AbortController === 'undefined' ? null : new AbortController();
      var timer = window.setTimeout(function () {
        if (settled) return;
        settled = true;
        if (controller) { try { controller.abort(); } catch (_) {} }
        resolve();
      }, LOAD_TIMEOUT);
      function finish(payload) {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        if (payload && typeof payload === 'object') {
          var source = payload.appearance && typeof payload.appearance === 'object' ? payload.appearance : payload;
          appearance = normalizeAppearance(source);
          if (!visitorPreference && appearance.defaultLanguage !== language) {
            language = appearance.defaultLanguage;
            apply(true);
          } else {
            apply(false);
          }
        }
        resolve();
      }
      var options = controller ? { signal: controller.signal } : {};
      try {
        window.fetch(endpoint, options).then(function (response) {
          if (!response || !response.ok) throw new Error('Appearance request failed');
          return response.json();
        }).then(finish, function () {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          resolve();
        });
      } catch (_) {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve();
      }
    });
  }

  function normalizeOverrides(source) {
    var output = {};
    if (!source || typeof source !== 'object' || Array.isArray(source)) return output;
    var keys = Object.keys(source);
    for (var i = 0; i < keys.length; i += 1) {
      var value = source[keys[i]];
      if (typeof value === 'string' && value.trim()) output[keys[i]] = value;
    }
    return output;
  }

  // Owner-written copy arrives on the same best-effort terms as the appearance settings: one request, one timeout,
  // and any failure keeps the shipped text. Values reach the page only through textContent and setAttribute, so the
  // copy cannot become markup even if a stored document is unexpected. apply(true) notifies the page scripts, so
  // copy rendered after first paint (product cards, visitor stats) is re-read with the override in place.
  function loadContent() {
    if (typeof window === 'undefined' || window.location.protocol === 'file:' || typeof window.fetch !== 'function') return Promise.resolve();
    var endpoint = apiUrl('/api/public/content');
    if (!endpoint) return Promise.resolve();
    return new Promise(function (resolve) {
      var settled = false;
      var controller = typeof AbortController === 'undefined' ? null : new AbortController();
      var timer = window.setTimeout(function () {
        if (settled) return;
        settled = true;
        if (controller) { try { controller.abort(); } catch (_) {} }
        resolve();
      }, LOAD_TIMEOUT);
      function finish(payload) {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        var source = payload && typeof payload === 'object' ? payload : {};
        content = { fa: normalizeOverrides(source.fa), en: normalizeOverrides(source.en) };
        apply(true);
        resolve();
      }
      var options = controller ? { signal: controller.signal } : {};
      try {
        window.fetch(endpoint, options).then(function (response) {
          if (!response || !response.ok) throw new Error('Content request failed');
          return response.json();
        }).then(finish, function () {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          resolve();
        });
      } catch (_) {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve();
      }
    });
  }

  function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
  }

  function localizeProduct(item) {
    if (!item || typeof item !== 'object') return item;
    var output = {};
    Object.keys(item).forEach(function (key) { output[key] = item[key]; });
    var translations = item.translations;
    var localized = translations && typeof translations === 'object' ? translations[language] : null;
    if (!localized || typeof localized !== 'object') return output;
    if (typeof localized.name === 'string' && localized.name) output.name = localized.name;
    if (typeof localized.description === 'string' && localized.description) output.description = localized.description;
    if (localized.specifications && typeof localized.specifications === 'object' && !Array.isArray(localized.specifications)) {
      var keys = Object.keys(localized.specifications);
      if (keys.length && typeof localized.specifications[keys[0]] === 'string') output.specifications = localized.specifications;
    }
    return output;
  }

  function formatNumber(value) {
    var numeric = Number(value);
    if (!isFinite(numeric)) return String(value);
    try {
      return new Intl.NumberFormat(language === 'fa' ? 'fa-IR' : 'en-US').format(numeric);
    } catch (_) {
      return String(numeric);
    }
  }

  function formatPrice(value) {
    return formatNumber(value) + ' ' + translate('currency.toman');
  }

  function formatDate(value) {
    var date = value instanceof Date ? value : new Date(value);
    if (isNaN(date.getTime())) return '';
    try {
      if (language === 'fa') {
        return new Intl.DateTimeFormat('fa-IR', {
          year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit'
        }).format(date);
      }
      return new Intl.DateTimeFormat('en-US', {
        year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
      }).format(date);
    } catch (_) {
      return date.toLocaleString();
    }
  }

  function onLanguageChange(callback) {
    if (typeof callback !== 'function') return function () {};
    listeners.push(callback);
    return function () {
      var index = listeners.indexOf(callback);
      if (index !== -1) listeners.splice(index, 1);
    };
  }

  window.ZarbangI18n = {
    ready: ready,
    languages: LANGUAGES.slice(),
    defaults: copyAppearance(),
    getLanguage: function () { return language; },
    getAppearance: copyAppearance,
    setLanguage: setLanguage,
    t: translate,
    hasKey: function (key) { return hasOwn(MESSAGES[language], key) || hasOwn(MESSAGES.en, key); },
    formatNumber: formatNumber,
    formatPrice: formatPrice,
    formatDate: formatDate,
    localizeProduct: localizeProduct,
    onLanguageChange: onLanguageChange
  };

  bindSwitches();
  apply(false);
  Promise.all([loadAppearance(), loadContent()]).then(function () {
    if (resolveReady) {
      resolveReady({ language: language, appearance: copyAppearance() });
      resolveReady = null;
    }
  });
}());
