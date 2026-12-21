'use strict';
// Bilingual account surface shared by auth.html, index.html and dashboard.html. Language comes from the ?lang=
// query only: nothing is written to localStorage, sessionStorage, IndexedDB or a cookie, and no network request is
// made for a language choice. Every string reaches the page through textContent or setAttribute, so a translation
// can never become markup. Internal /account/ links are kept on the selected language by rewriting their query.
(function () {
  var LANGS = ['fa', 'en'];
  var MESSAGES = {
    fa: {
      'common.skip': 'پرش به محتوا',
      'common.home': 'پایگاه زربانگ',
      'common.brandAccount': 'حساب کاربری',
      'common.brandPrivate': 'گام خصوصی',
      'common.brandDashboard': 'داشبورد حساب',
      'common.busy': 'در حال…',

      'nav.account': 'بخش‌های حساب',
      'nav.signin': 'ورود',
      'nav.register': 'ثبت‌نام',
      'nav.dashboard': 'داشبورد',
      'nav.language': 'زبان',

      'doc.auth': 'حساب کاربری زربانگ',
      'doc.verify': 'تأیید حساب · زربانگ',
      'doc.reset': 'بازیابی گذرواژه · زربانگ',
      'doc.dashboard': 'داشبورد حساب کاربری · زربانگ',

      'auth.eyebrow': 'فضای خصوصی',
      'auth.login.title': 'ورود به حساب کاربری',
      'auth.login.intro': 'با رایانامه و گذرواژهٔ خود وارد شوید.',
      'auth.register.title': 'ساخت حساب کاربری',
      'auth.register.intro': 'برای شروع، رایانامه و گذرواژهٔ تازهٔ خود را وارد کنید.',
      'auth.forgot.title': 'بازیابی گذرواژه',
      'auth.forgot.intro': 'نشانی رایانامهٔ حساب خود را وارد کنید.',
      'auth.pending.title': 'رایانامهٔ خود را تأیید کنید',
      'auth.pending.intro': 'پیوند تأیید برای شما ارسال شد.',
      'auth.tabs.aria': 'ورود یا ثبت‌نام',
      'auth.footer': 'زربانگ · حساب کاربری —',

      'field.email': 'رایانامه',
      'field.password': 'گذرواژه',
      'field.displayName': 'نام نمایشی (اختیاری)',
      'field.accountEmail': 'رایانامهٔ حساب',

      'auth.register.displayNameHint': 'فقط همین یک مورد اختیاری است. نام قانونی، شمارهٔ تماس، نشانی پستی یا شمارهٔ شناسایی برای ساخت حساب لازم نیست.',
      'auth.register.passwordHint': 'گذرواژه باید دست‌کم ۱۴ و دست‌بیش ۱۲۸ نویسه باشد.',
      'auth.register.confirmLabel': 'تکرار گذرواژه',
      'auth.register.termsPrefix': 'با ',
      'auth.register.termsLink': 'قوانین و شرایط (پیش‌نویس)',
      'auth.register.termsSuffix': ' موافقم و می‌پذیرم.',
      'auth.register.submit': 'ساخت حساب',
      'auth.register.loginLink': 'قبلاً ثبت‌نام کرده‌اید؟ وارد شوید',
      'auth.login.submit': 'ورود',
      'auth.login.forgotLink': 'گذرواژه را فراموش کرده‌اید؟',
      'auth.login.pendingLink': 'پیام تأیید را دریافت نکرده‌اید؟',
      'auth.login.registerLink': 'حساب ندارید؟ ثبت‌نام',

      'auth.pending.detailPrefix': 'پیوند تأیید برای شما ارسال شد. برای فعال شدن حساب، آن پیوند را باز کنید و روی ',
      'auth.pending.detailStrong': 'تأیید حساب من',
      'auth.pending.detailSuffix': ' بزنید. این پیوند ۲۴ ساعت معتبر است و هر پیام جدید، پیام پیشین را بازنشسته می‌کند.',
      'auth.pending.resend': 'ارسال دوبارهٔ پیام تأیید',
      'auth.pending.backLink': 'به صفحهٔ ورود بازگردم',

      'auth.forgot.detail': 'نشانی رایانامهٔ حساب خود را وارد کنید تا در صورت وجود حساب، پیوند ساخت گذرواژهٔ تازه برایتان ارسال شود.',
      'auth.forgot.done': 'اگر حسابی با این نشانی وجود داشته باشد، پیوند بازیابی برای شما ارسال می‌شود. این پیوند ۳۰ دقیقه معتبر است.',
      'auth.forgot.submit': 'ارسال پیوند بازیابی',
      'auth.forgot.backLink': 'بازگشت به ورود',

      'auth.notice.resend': 'درخواست ثبت شد. اگر این نشانی منتظر تأیید باشد، پیام تازه‌ای ارسال می‌شود و پیام قبلی بازنشسته می‌گردد.',
      'auth.notice.registrationDisabled': 'ثبت‌نام عمومی هنوز باز نشده است. اگر حساب دارید وارد شوید.',

      'auth.error.displayName': 'نام نمایشی باید دست‌بیش ۵۰ نویسه باشد.',
      'auth.error.passwordLength': 'گذرواژه باید دست‌کم ۱۴ و دست‌بیش ۱۲۸ نویسه باشد.',
      'auth.error.passwordMismatch': 'دو گذرواژه یکسان نیستند.',
      'auth.error.terms': 'برای ساخت حساب باید قوانین و شرایط زربانگ را بپذیرید.',
      'auth.error.termsUpdated': 'قوانین و شرایط پس از بازکردن این فرم به‌روز شد. لطفاً نسخهٔ تازه را ببینید و دوباره بپذیرید.',
      'auth.error.400': 'اطلاعات وارد شده معتبر نیست. لطفاً دوباره تلاش کنید.',
      'auth.error.401': 'رایانامه یا گذرواژه درست نیست.',
      'auth.error.403': 'اعتبار درخواست تأیید نشد. صفحه را تازه‌سازی کنید و دوباره تلاش کنید.',
      'auth.error.404': 'سرویس حساب کاربری در دسترس نیست.',
      'auth.error.409': 'این درخواست انجام نشد. لطفاً دوباره تلاش کنید.',
      'auth.error.415': 'قالب درخواست پشتیبانی نمی‌شود.',
      'auth.error.429': 'تلاش‌ها بیش از حد مجاز شده است. کمی بعد دوباره امتحان کنید.',
      'auth.error.default': 'درخواست انجام نشد. لطفاً دوباره تلاش کنید.',

      'account.eyebrow': 'فضای خصوصی',
      'account.verify.title': 'تأیید حساب کاربری',
      'account.verify.intro': 'با پیوند امنی که در رایانامه خود دریافت کرده‌اید ادامه دهید. این صفحه پیش از زدن دکمهٔ زیر، هیچ بخشی از پیوند را به کارگاه نمی‌فرستد.',
      'account.verify.detailPrefix': 'برای فعال شدن حساب، روی ',
      'account.verify.detailStrong': 'تأیید حساب من',
      'account.verify.detailSuffix': ' بزنید. ربات‌های پویش‌کنندهٔ رایانامه این دکمه را نمی‌زنند، بنابراین باز کردن پیام به‌تنهایی حساب را فعال نمی‌کند.',
      'account.verify.submit': 'تأیید حساب من',
      'account.reset.title': 'ساخت گذرواژهٔ تازه برای زربانگ',
      'account.reset.intro': 'گذرواژهٔ تازهٔ خود را انتخاب کنید. این پیوند یک‌بارمصرف است و پس از ذخیره، باید دوباره وارد شوید.',
      'account.reset.detail': 'گذرواژهٔ تازه‌ای برای حساب خود انتخاب کنید. دست‌کم ۱۴ نویسه باشد. پس از تغییر، باید دوباره وارد شوید.',
      'account.reset.newPassword': 'گذرواژهٔ تازه',
      'account.reset.confirmPassword': 'تکرار گذرواژهٔ تازه',
      'account.reset.submit': 'ذخیرهٔ گذرواژهٔ تازه',
      'account.backLogin': 'به صفحهٔ ورود بازگردم',
      'account.result.login': 'ورود به حساب',
      'account.footer': 'زربانگ · تأیید حساب و بازیابی گذرواژه —',

      'account.error.400': 'این پیوند معتبر نیست. لطفاً تازه‌ترین پیام رایانامه خود را باز کنید.',
      'account.error.403': 'اعتبار درخواست تأیید نشد. صفحه را تازه‌سازی کنید و دوباره تلاش کنید.',
      'account.error.404': 'سرویس حساب کاربری در دسترس نیست.',
      'account.error.409': 'این پیوند قبلاً استفاده شده است. لطفاً پیام تازه‌ای درخواست کنید.',
      'account.error.429': 'تلاش‌ها بیش از حد مجاز شده است. کمی بعد دوباره امتحان کنید.',
      'account.error.default': 'درخواست انجام نشد. لطفاً دوباره تلاش کنید.',
      'account.error.noTokenVerify': 'این پیوند کد یک‌بارمصرف خود را ندارد. لطفاً تازه‌ترین پیام را باز کنید.',
      'account.error.noTokenReset': 'این پیوند کد یک‌بارمصرف خود را ندارد. لطفاً پیام تازه‌ای درخواست کنید.',
      'account.error.missingVerify': 'کد تأیید در این پیوند پیدا نشد. لطفاً پیوند را از رایانامهٔ خود باز کنید.',
      'account.error.missingReset': 'کد بازیابی در این پیوند پیدا نشد. لطفاً پیوند را از رایانامهٔ خود باز کنید یا پیام تازه‌ای بگیرید.',
      'account.error.passwordLength': 'گذرواژهٔ تازه باید دست‌کم ۱۴ و دست‌بیش ۱۲۸ نویسه باشد.',
      'account.error.passwordMismatch': 'دو گذرواژه یکسان نیستند.',
      'account.success.verify': 'حساب شما فعال شد. اکنون می‌توانید با رایانامه و گذرواژهٔ خود وارد شوید.',
      'account.success.reset': 'گذرواژهٔ شما تغییر کرد و همهٔ نشست‌های پیشین بسته شدند. با گذرواژهٔ تازه وارد شوید.',

      'dash.gate.title': 'برای دیدن این صفحه وارد شوید',
      'dash.gate.sub': 'نشست فعالی پیدا نشد یا سرویس حساب کاربری در این محیط فعال نیست.',
      'dash.gate.button': 'ورود به حساب',
      'dash.account.title': 'حساب کاربری شما',
      'dash.account.sub': 'اطلاعات پایهٔ حساب و وضعیت نشست جاری.',
      'dash.fact.email': 'رایانامه',
      'dash.fact.displayName': 'نام نمایشی',
      'dash.fact.status': 'وضعیت',
      'dash.fact.terms': 'پذیرش قوانین',
      'dash.fact.created': 'تاریخ ساخت',
      'dash.fact.lastLogin': 'آخرین ورود',
      'dash.fact.expires': 'انقضای این نشست',
      'dash.sessions.title': 'نشست‌های فعال',
      'dash.sessions.sub': 'هر دستگاهی که با آن وارد شده‌اید اینجا فهرست می‌شود. با «خروج» می‌توانید یک نشست را ببندید.',
      'dash.sessions.empty': 'نشست فعال دیگری ثبت نشده است.',
      'dash.actions.title': 'مدیریت دسترسی',
      'dash.actions.sub': 'خروج، کوکی نشست را بازنشسته می‌کند. در صورت نیاز می‌توانید همهٔ دستگاه‌ها را خارج کنید.',
      'dash.logout.current': 'خروج از این دستگاه',
      'dash.logout.all': 'خروج از همهٔ نشست‌ها',
      'dash.confirm.text': 'همهٔ نشست‌ها، از جمله همین دستگاه، بسته می‌شوند. برای ادامه تأیید کنید.',
      'dash.confirm.yes': 'تأیید خروج از همه',
      'dash.confirm.no': 'لغو',
      'dash.footer': 'زربانگ · داشبورد حساب کاربری —',
      'dash.status.active': 'فعال و تأییدشده',
      'dash.status.inactive': 'در انتظار/غیرفعال',
      'dash.session.currentTitle': 'این دستگاه',
      'dash.session.otherTitle': 'نشست دیگر',
      'dash.session.currentChip': 'نشست جاری',
      'dash.session.revoke': 'خروج',
      'dash.session.created': 'ساخته‌شده:',
      'dash.session.lastSeen': 'آخرین فعالیت:',
      'dash.session.expires': 'انقضا:',
      'dash.error.400': 'درخواست معتبر نبود.',
      'dash.error.401': 'برای این کار باید وارد حساب شوید.',
      'dash.error.403': 'اعتبار درخواست تأیید نشد.',
      'dash.error.404': 'سرویس حساب کاربری در دسترس نیست.',
      'dash.error.429': 'تلاش‌ها بیش از حد مجاز است. کمی بعد دوباره امتحان کنید.',
      'dash.error.default': 'درخواست انجام نشد.',
      'dash.rel.none': 'بی‌اعلام',
      'dash.rel.moment': 'چند لحظه پیش',
      'dash.rel.minutes': '{n} دقیقه پیش',
      'dash.rel.hours': '{n} ساعت پیش',
      'dash.rel.yesterday': 'دیروز',
      'dash.rel.days': '{n} روز پیش'
    },
    en: {
      'common.skip': 'Skip to content',
      'common.home': 'Zarbang home',
      'common.brandAccount': 'Account',
      'common.brandPrivate': 'Private access',
      'common.brandDashboard': 'Account dashboard',
      'common.busy': 'Working…',

      'nav.account': 'Account sections',
      'nav.signin': 'Sign in',
      'nav.register': 'Register',
      'nav.dashboard': 'Dashboard',
      'nav.language': 'Language',

      'doc.auth': 'Zarbang Account',
      'doc.verify': 'Verify account · Zarbang',
      'doc.reset': 'Reset password · Zarbang',
      'doc.dashboard': 'Account dashboard · Zarbang',

      'auth.eyebrow': 'Private access',
      'auth.login.title': 'Sign in to your account',
      'auth.login.intro': 'Sign in with your email and password.',
      'auth.register.title': 'Create an account',
      'auth.register.intro': 'Enter your email and a new password to get started.',
      'auth.forgot.title': 'Reset your password',
      'auth.forgot.intro': 'Enter the email address for your account.',
      'auth.pending.title': 'Verify your email',
      'auth.pending.intro': 'A verification link has been sent.',
      'auth.tabs.aria': 'Sign in or register',
      'auth.footer': 'Zarbang · Account —',

      'field.email': 'Email',
      'field.password': 'Password',
      'field.displayName': 'Display name (optional)',
      'field.accountEmail': 'Account email',

      'auth.register.displayNameHint': 'This is the only optional field. A legal name, phone number, postal address or identity number is not required to create an account.',
      'auth.register.passwordHint': 'Use at least 14 and at most 128 characters.',
      'auth.register.confirmLabel': 'Confirm password',
      'auth.register.termsPrefix': 'I agree to and accept the ',
      'auth.register.termsLink': 'Terms and Conditions (Draft)',
      'auth.register.termsSuffix': '.',
      'auth.register.submit': 'Create account',
      'auth.register.loginLink': 'Already registered? Sign in',
      'auth.login.submit': 'Sign in',
      'auth.login.forgotLink': 'Forgot your password?',
      'auth.login.pendingLink': "Didn't receive the verification email?",
      'auth.login.registerLink': "Don't have an account? Register",

      'auth.pending.detailPrefix': 'A verification link has been sent. Open that link and press ',
      'auth.pending.detailStrong': 'Verify my account',
      'auth.pending.detailSuffix': ' to activate your account. The link is valid for 24 hours, and each new message retires the previous one.',
      'auth.pending.resend': 'Resend verification email',
      'auth.pending.backLink': 'Back to sign in',

      'auth.forgot.detail': 'Enter your account email address and, if an account exists, a link to choose a new password will be sent to you.',
      'auth.forgot.done': 'If an account exists for this address, a recovery link will be sent to you. The link is valid for 30 minutes.',
      'auth.forgot.submit': 'Send recovery link',
      'auth.forgot.backLink': 'Back to sign in',

      'auth.notice.resend': 'Request received. If this address is awaiting verification, a new message will be sent and the earlier one retired.',
      'auth.notice.registrationDisabled': 'Public registration is not open yet. Sign in if you already have an account.',

      'auth.error.displayName': 'Display name must be at most 50 characters.',
      'auth.error.passwordLength': 'Password must be between 14 and 128 characters.',
      'auth.error.passwordMismatch': 'The passwords do not match.',
      'auth.error.terms': 'You must accept the Zarbang Terms and Conditions to create an account.',
      'auth.error.termsUpdated': 'The Terms and Conditions changed after you opened this form. Please read the current version and accept it again.',
      'auth.error.400': 'The information entered is not valid. Please try again.',
      'auth.error.401': 'Email or password is incorrect.',
      'auth.error.403': 'The request could not be verified. Refresh the page and try again.',
      'auth.error.404': 'The account service is unavailable.',
      'auth.error.409': 'The request could not be completed. Please try again.',
      'auth.error.415': 'The request format is not supported.',
      'auth.error.429': 'Too many attempts. Try again later.',
      'auth.error.default': 'The request could not be completed. Please try again.',

      'account.eyebrow': 'Private access',
      'account.verify.title': 'Verify your account',
      'account.verify.intro': 'Continue with the secure link you received by email. This page sends no part of the link to the server until you press the button below.',
      'account.verify.detailPrefix': 'To activate your account, press ',
      'account.verify.detailStrong': 'Verify my account',
      'account.verify.detailSuffix': '. Email-scanning bots do not press this button, so opening the message alone cannot activate the account.',
      'account.verify.submit': 'Verify my account',
      'account.reset.title': 'Choose a new Zarbang password',
      'account.reset.intro': 'Choose a new password. This link is single-use and you will need to sign in again after saving.',
      'account.reset.detail': 'Choose a new password for your account. Use at least 14 characters. You will need to sign in again after the change.',
      'account.reset.newPassword': 'New password',
      'account.reset.confirmPassword': 'Confirm new password',
      'account.reset.submit': 'Save new password',
      'account.backLogin': 'Back to sign in',
      'account.result.login': 'Sign in',
      'account.footer': 'Zarbang · Account verification and password recovery —',

      'account.error.400': 'This link is not valid. Open the latest message in your email.',
      'account.error.403': 'The request could not be verified. Refresh the page and try again.',
      'account.error.404': 'The account service is unavailable.',
      'account.error.409': 'This link has already been used. Request a new message.',
      'account.error.429': 'Too many attempts. Try again later.',
      'account.error.default': 'The request could not be completed. Please try again.',
      'account.error.noTokenVerify': 'This link has no one-time code. Open the latest message.',
      'account.error.noTokenReset': 'This link has no one-time code. Request a new message.',
      'account.error.missingVerify': 'No verification code was found in this link. Open the link from your email.',
      'account.error.missingReset': 'No recovery code was found in this link. Open the link from your email or request a new message.',
      'account.error.passwordLength': 'The new password must be between 14 and 128 characters.',
      'account.error.passwordMismatch': 'The passwords do not match.',
      'account.success.verify': 'Your account is active. You can now sign in with your email and password.',
      'account.success.reset': 'Your password was changed and all previous sessions were closed. Sign in with your new password.',

      'dash.gate.title': 'Sign in to view this page',
      'dash.gate.sub': 'No active session was found, or the account service is not enabled in this environment.',
      'dash.gate.button': 'Sign in',
      'dash.account.title': 'Your account',
      'dash.account.sub': 'Basic account details and current session status.',
      'dash.fact.email': 'Email',
      'dash.fact.displayName': 'Display name',
      'dash.fact.status': 'Status',
      'dash.fact.terms': 'Terms acceptance',
      'dash.fact.created': 'Created',
      'dash.fact.lastLogin': 'Last sign-in',
      'dash.fact.expires': 'This session expires',
      'dash.sessions.title': 'Active sessions',
      'dash.sessions.sub': 'Every device signed in to your account is listed here. Use Sign out to end one session.',
      'dash.sessions.empty': 'No other active sessions are recorded.',
      'dash.actions.title': 'Access management',
      'dash.actions.sub': 'Signing out retires the session cookie. You can sign out every device if needed.',
      'dash.logout.current': 'Sign out this device',
      'dash.logout.all': 'Sign out all sessions',
      'dash.confirm.text': 'All sessions, including this device, will be closed. Confirm to continue.',
      'dash.confirm.yes': 'Confirm sign out all',
      'dash.confirm.no': 'Cancel',
      'dash.footer': 'Zarbang · Account dashboard —',
      'dash.status.active': 'Active and verified',
      'dash.status.inactive': 'Pending/disabled',
      'dash.session.currentTitle': 'This device',
      'dash.session.otherTitle': 'Another session',
      'dash.session.currentChip': 'Current session',
      'dash.session.revoke': 'Sign out',
      'dash.session.created': 'Created:',
      'dash.session.lastSeen': 'Last active:',
      'dash.session.expires': 'Expires:',
      'dash.error.400': 'The request was not valid.',
      'dash.error.401': 'You must sign in to do this.',
      'dash.error.403': 'The request could not be verified.',
      'dash.error.404': 'The account service is unavailable.',
      'dash.error.429': 'Too many attempts. Try again later.',
      'dash.error.default': 'The request could not be completed.',
      'dash.rel.none': 'Unknown',
      'dash.rel.moment': 'Moments ago',
      'dash.rel.minutes': '{n} min ago',
      'dash.rel.hours': '{n} h ago',
      'dash.rel.yesterday': 'Yesterday',
      'dash.rel.days': '{n} days ago'
    }
  };

  var language = readLanguage();
  var listeners = [];

  function readLanguage() {
    if (typeof window === 'undefined' || !window.location) return 'fa';
    var match = /(?:^\?|&)lang=([^&]+)/.exec(String(window.location.search || ''));
    if (!match) return 'fa';
    var value = match[1];
    try { value = decodeURIComponent(value); } catch (_) { return 'fa'; }
    value = String(value).toLowerCase();
    return LANGS.indexOf(value) !== -1 ? value : 'fa';
  }

  function t(key, vars) {
    var pack = MESSAGES[language] || MESSAGES.fa;
    var text = Object.prototype.hasOwnProperty.call(pack, key) ? pack[key] : MESSAGES.fa[key];
    if (typeof text !== 'string') return key;
    if (!vars) return text;
    return text.replace(/\{(\w+)\}/g, function (match, name) {
      return Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match;
    });
  }

  function withLanguage(url) {
    if (typeof url !== 'string' || !url || url.charAt(0) === '#' || /^(?:[a-z]+:)?\/\//i.test(url)) return url;
    var hashIndex = url.indexOf('#');
    var hash = hashIndex === -1 ? '' : url.slice(hashIndex);
    var base = hashIndex === -1 ? url : url.slice(0, hashIndex);
    var queryIndex = base.indexOf('?');
    var pathname = queryIndex === -1 ? base : base.slice(0, queryIndex);
    var query = queryIndex === -1 ? '' : base.slice(queryIndex + 1);
    var parts = query ? query.split('&') : [];
    var kept = [];
    for (var i = 0; i < parts.length; i += 1) {
      if (!parts[i] || /^lang=/.test(parts[i])) continue;
      kept.push(parts[i]);
    }
    if (language !== 'fa') kept.push('lang=' + language);
    return pathname + (kept.length ? '?' + kept.join('&') : '') + hash;
  }

  function queryAll(selector) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return [];
    return document.querySelectorAll(selector);
  }

  function applyDocument() {
    if (typeof document === 'undefined') return;
    var root = document.documentElement;
    if (root && typeof root.setAttribute === 'function') {
      root.setAttribute('lang', language);
      root.setAttribute('dir', language === 'fa' ? 'rtl' : 'ltr');
      root.setAttribute('data-lang', language);
    }
    if (document.body && typeof document.body.getAttribute === 'function') {
      var titleKey = document.body.getAttribute('data-i18n-doc-title');
      if (titleKey) document.title = t(titleKey);
    }
  }

  function applyStatic() {
    var nodes = queryAll('[data-i18n]');
    for (var i = 0; i < nodes.length; i += 1) {
      var key = nodes[i].getAttribute && nodes[i].getAttribute('data-i18n');
      if (key) nodes[i].textContent = t(key);
    }
    var labels = queryAll('[data-i18n-aria-label]');
    for (var j = 0; j < labels.length; j += 1) {
      var ariaKey = labels[j].getAttribute && labels[j].getAttribute('data-i18n-aria-label');
      if (ariaKey) labels[j].setAttribute('aria-label', t(ariaKey));
    }
    var titles = queryAll('[data-i18n-title]');
    for (var k = 0; k < titles.length; k += 1) {
      var titleKey = titles[k].getAttribute && titles[k].getAttribute('data-i18n-title');
      if (titleKey) titles[k].setAttribute('title', t(titleKey));
    }
  }

  function applySwitches() {
    var switches = queryAll('[data-account-lang]');
    for (var i = 0; i < switches.length; i += 1) {
      var code = switches[i].getAttribute && switches[i].getAttribute('data-account-lang');
      switches[i].setAttribute('aria-pressed', code === language ? 'true' : 'false');
    }
  }

  function applyLinks() {
    var links = queryAll('a[href]');
    for (var i = 0; i < links.length; i += 1) {
      var href = links[i].getAttribute && links[i].getAttribute('href');
      if (href && href.indexOf('/account/') === 0) links[i].setAttribute('href', withLanguage(href));
    }
  }

  function notify() {
    for (var i = 0; i < listeners.length; i += 1) {
      try { listeners[i](language); } catch (_) { /* Keep listeners independent. */ }
    }
  }

  function apply() {
    applyDocument();
    applyStatic();
    applySwitches();
    applyLinks();
  }

  function updateAddress(pathname) {
    if (typeof window === 'undefined' || !window.location || !window.history || typeof window.history.replaceState !== 'function') return;
    var base = typeof pathname === 'string' && pathname ? pathname : window.location.pathname;
    try { window.history.replaceState(null, '', withLanguage(base)); } catch (_) { /* history may be unavailable */ }
  }

  function setLanguage(value) {
    if (LANGS.indexOf(value) === -1) return language;
    var changed = value !== language;
    language = value;
    apply();
    if (changed) notify();
    return language;
  }

  function bindSwitches() {
    var switches = queryAll('[data-account-lang]');
    for (var i = 0; i < switches.length; i += 1) {
      (function (button) {
        if (!button.addEventListener) return;
        button.addEventListener('click', function (event) {
          if (event && event.preventDefault) event.preventDefault();
          var code = button.getAttribute('data-account-lang');
          if (LANGS.indexOf(code) === -1) return;
          if (code !== language) {
            setLanguage(code);
            updateAddress();
          }
        });
      }(switches[i]));
    }
  }

  function onChange(listener) {
    if (typeof listener === 'function') listeners.push(listener);
  }

  function start() {
    apply();
    bindSwitches();
  }

  window.ZarbangAccountI18n = {
    t: t,
    getLanguage: function () { return language; },
    setLanguage: setLanguage,
    withLanguage: withLanguage,
    updateAddress: updateAddress,
    onChange: onChange,
    apply: apply
  };

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
  }
}());
