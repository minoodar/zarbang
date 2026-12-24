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
      'dash.rel.days': '{n} روز پیش',
      'dash.money.toman': ' تومان',
      'dash.auction.title': 'مزایده‌ها',
      'dash.auction.sub': 'مزایده‌هایی که می‌توانید در آن‌ها وارد شوید، همراه با ورودهای شما، هزینه‌های ثبت‌شده و فاکتور نهایی.',
      'dash.auction.openTitle': 'باز برای ورود',
      'dash.auction.openEmpty': 'هم‌اکنون مزایدهٔ بازی برای ورود وجود ندارد.',
      'dash.auction.myTitle': 'ورودهای شما',
      'dash.auction.myEmpty': 'شما هنوز در هیچ مزایده‌ای وارد نشده‌اید.',
      'dash.auction.emptyLink': 'فهرست آثار',
      'dash.auction.reload': 'به‌روزرسانی وضعیت',
      'dash.auction.join': 'ورود در مزایده',
      'dash.auction.detail': 'جزئیات و هزینه‌ها',
      'dash.auction.bid': 'پیشنهاد دادن',
      'dash.auction.bidLabel': 'مبلغ پیشنهاد (تومان)',
      'dash.auction.bidSubmit': 'ثبت پیشنهاد',
      'dash.auction.bidCancel': 'انصراف',
      'dash.auction.bidHint': 'کمینهٔ این مزایده {min} است و پیشنهادها باید {step} بالاتر روند.',
      'dash.auction.bidHintNoStep': 'کمینهٔ این مزایده {min} است.',
      'dash.auction.bidInvalid': 'مبلغ باید یک عدد صحیح بزرگ‌تر از صفر باشد.',
      'dash.auction.bidPlaced': 'پیشنهاد شما ثبت شد: {amount}',
      'dash.auction.bidReplayed': 'این پیشنهاد پیش‌تر ثبت شده بود؛ مبلغ ثبت‌شده همان {amount} باقی می‌ماند.',
      'dash.auction.error.400': 'این مبلغ با قواعد پیشنهادِ این مزایده سازگار نیست.',
      'dash.auction.error.409': 'این مزایده پیشنهاد نمی‌پذیرد، یا ورود شما هنوز فعال نشده است.',
      'dash.auction.joinDone': 'ورود شما ثبت شد. هزینهٔ ورود {fee} و سپردهٔ {deposit} است. پس از ثبت پرداخت توسط مالک، می‌توانید پیشنهاد دهید.',
      'dash.auction.pendingDeposit': 'در انتظار ثبت سپرده',
      'dash.auction.fact.state': 'وضعیت',
      'dash.auction.fact.closes': 'پایان مزایده',
      'dash.auction.fact.min': 'کمینهٔ پیشنهاد',
      'dash.auction.fact.top': 'بالاترین پیشنهاد',
      'dash.auction.fact.bids': 'تعداد پیشنهادها',
      'dash.auction.fact.entry': 'هزینهٔ ورود پرداختی',
      'dash.auction.fact.deposit': 'سپردهٔ نگه‌داشته',
      'dash.auction.fact.depositStatus': 'وضعیت سپرده',
      'dash.auction.fact.part': 'وضعیت ورود',
      'dash.auction.fact.yourTop': 'بالاترین پیشنهاد شما',
      'dash.auction.fact.yourBids': 'پیشنهادهای شما',
      'dash.auction.fact.tariff': 'تعرفهٔ هزینه‌ها',
      'dash.auction.leading': 'پیشرو هستید',
      'dash.auction.costsTitle': 'هزینهٔ شرکت در این مزایده',
      'dash.auction.entryFee': 'هزینهٔ ورود',
      'dash.auction.entryFeeNote': 'بازگرداندنی نیست و از قیمت پایانی کسر نمی‌شود.',
      'dash.auction.deposit': 'سپرده',
      'dash.auction.depositNote': 'اگر برنده شوید، به فاکتور شما منظور می‌شود.',
      'dash.auction.buyerFee': 'حق‌الزحمهٔ خریدار',
      'dash.auction.buyerFeePercent': '{rate}٪ از قیمت پایانی',
      'dash.auction.shipping': 'ارسال',
      'dash.auction.shippingBuyer': 'بر عهدهٔ خریدار',
      'dash.auction.shippingSeller': 'بر عهدهٔ فروشنده',
      'dash.auction.shippingNone': 'تعیین نشده',
      'dash.auction.shippingEstimate': 'برآورد؛ پیش از صدور فاکتور تأیید می‌شود.',
      'dash.auction.payableNow': 'قابل پرداخت برای ورود',
      'dash.auction.decisionNote': 'بالاترین پیشنهاد به‌تنهایی برندهٔ قطعی را مشخص نمی‌کند. پس از بسته‌شدن مزایده، مالک پیشنهاد را بررسی و تصمیم نهایی را می‌گیرد.',
      'dash.auction.settlementTitle': 'پروندهٔ مالی شما',
      'dash.auction.settlementNone': 'هنوز پروندهٔ مالی برای شما محاسبه نشده است.',
      'dash.auction.settlement.stage': 'مرحلهٔ تسویه',
      'dash.auction.settlement.payable': 'قابل پرداخت',
      'dash.auction.settlement.refundable': 'قابل بازگشت',
      'dash.auction.settlement.invoice': 'فاکتور نهایی',
      'dash.auction.settlement.invoiceYes': 'صادر شده',
      'dash.auction.settlement.invoiceNo': 'صادر نشده',
      'dash.auction.settlement.record': 'شناسهٔ پرونده',
      'dash.auction.settlement.computed': 'محاسبه در',
      'dash.auction.settlement.engine': 'نسخهٔ موتور هزینه',
      'dash.auction.reconcile.ok': 'پرونده با دفتر مالی مطابقت دارد.',
      'dash.auction.reconcile.issue': 'مغایرتی در این پرونده ثبت شده است؛ با پشتیبانی هماهنگ کنید.',
      'dash.auction.state.draft': 'پیش‌نویس',
      'dash.auction.state.scheduled': 'زمان‌بندی‌شده',
      'dash.auction.state.open': 'باز',
      'dash.auction.state.closed': 'بسته‌شده',
      'dash.auction.state.decision': 'در انتظار تصمیم مالک',
      'dash.auction.state.confirmed': 'تأییدشده',
      'dash.auction.state.rejected': 'ردشده',
      'dash.auction.state.cancelled': 'لغوشده',
      'dash.auction.state.defaulted': 'نقض شده',
      'dash.auction.state.preEntry': 'پیش از ورود',
      'dash.auction.state.proposed': 'پیشنهاد برنده',
      'dash.auction.state.notWinner': 'برنده نشده',
      'dash.auction.state.unknown': 'نامشخص',
      'dash.auction.part.pending': 'ورود ثبت‌شده',
      'dash.auction.part.active': 'ورود فعال',
      'dash.auction.part.withdrawn': 'کنار رفته',
      'dash.auction.part.disqualified': 'حذف‌شده',
      'dash.auction.dep.none': 'سپرده‌گذاری نشده',
      'dash.auction.dep.held': 'سپرده نگه‌داشته شده',
      'dash.auction.dep.credited': 'به فاکتور منظور شد',
      'dash.auction.dep.refunded': 'بازگردانده شد',
      'dash.auction.dep.capture_pending': 'در انتظار ثبت پرداخت',
      'dash.orders.title': 'سفارش‌های من',
      'dash.orders.sub': 'سفارش‌هایی که مالک برای برندهٔ تأییدشدهٔ یک مزایده ساخته است، همراه با وضعیت آماده‌سازی، ارسال و تحویل.',
      'dash.orders.empty': 'شما هنوز سفارشی ندارید.',
      'dash.orders.reload': 'به‌روزرسانی وضعیت',
      'dash.orders.open': 'جزئیات و رهگیری',
      'dash.orders.hasDelivery': 'اطلاعات تحویل ثبت شد',
      'dash.orders.trackingChip': 'رهگیری',
      'dash.orders.referenceChip': 'شناسهٔ سفارش',
      'dash.orders.revision': 'نسخه {n}',
      'dash.orders.state.created': 'سفارش ساخته شد',
      'dash.orders.state.preparing': 'در حال آماده‌سازی',
      'dash.orders.state.shipped': 'ارسال شد',
      'dash.orders.state.delivered': 'تحویل شد',
      'dash.orders.state.cancelled': 'لغو شد',
      'dash.orders.state.unknown': 'نامشخص',
      'dash.orders.event.created': 'سفارش ساخته شد',
      'dash.orders.event.delivery': 'اطلاعات تحویل ذخیره شد',
      'dash.orders.event.preparing': 'آماده‌سازی آغاز شد',
      'dash.orders.event.shipped': 'به شرکت حمل سپرده شد',
      'dash.orders.event.delivered': 'تحویل تأیید شد',
      'dash.orders.event.cancelled': 'سفارش لغو شد',
      'dash.orders.event.unknown': 'رویداد',
      'dash.orders.actor.owner': 'مالک',
      'dash.orders.actor.customer': 'شما',
      'dash.orders.actor.system': 'سامانه',
      'dash.orders.actor.unknown': 'نامشخص',
      'dash.orders.fact.created': 'زمان ساخت',
      'dash.orders.fact.updated': 'آخرین به‌روزرسانی',
      'dash.orders.fact.shipped': 'زمان ارسال',
      'dash.orders.fact.delivered': 'زمان تحویل',
      'dash.orders.fact.carrier': 'شرکت حمل',
      'dash.orders.fact.tracking': 'کد رهگیری',
      'dash.orders.fact.reason': 'دلیل لغو',
      'dash.orders.historyTitle': 'تاریخچهٔ این سفارش',
      'dash.orders.historyEmpty': 'رویدادی برای این سفارش ثبت نشده است.',
      'dash.orders.deliveryTitle': 'اطلاعات تحویل',
      'dash.orders.deliveryNone': 'هنوز نشانی‌ای ثبت نکرده‌اید. پیش از ارسال بسته می‌توانید آن را وارد کنید.',
      'dash.orders.deliveryMissing': 'برای این سفارش اطلاعات تحویلی ثبت نشده و زمان ثبت آن گذشته است.',
      'dash.orders.deliveryErased': 'اطلاعات تحویل این سفارش در {at} پاک شده است و دیگر در هیچ جدولی نگهداری نمی‌شود.',
      'dash.orders.deliveryEditable': 'تا پیش از ارسال بسته می‌توانید این اطلاعات را درست کنید.',
      'dash.orders.deliveryFrozen': 'بسته ارسال شده است؛ نشانی ثبت‌شده دیگر قابل تغییر نیست.',
      'dash.orders.editDelivery': 'ثبت یا ویرایش اطلاعات تحویل',
      'dash.orders.deliveryLocked': 'امکان ویرایش اطلاعات تحویل نیست',
      'dash.orders.deliveryFor': 'اطلاعات تحویل برای «{lot}»',
      'dash.orders.name': 'نام گیرنده',
      'dash.orders.phone': 'تلفن همراه',
      'dash.orders.address': 'نشانی کامل',
      'dash.orders.postal': 'کد پستی',
      'dash.orders.city': 'شهر',
      'dash.orders.note': 'یادداشت برای بسته',
      'dash.orders.privacy': 'این اطلاعات فقط برای همین سفارش ذخیره می‌شود؛ در فهرست سفارش‌ها نمایش داده نمی‌شود و پس از ارسال بسته قابل تغییر نیست.',
      'dash.orders.deliverySubmit': 'ذخیرهٔ اطلاعات تحویل',
      'dash.orders.deliveryCancel': 'بستن',
      'dash.orders.error.incomplete': 'نام گیرنده، تلفن و نشانی کامل لازم است.',
      'dash.orders.error.400': 'این اطلاعات با قواعد نشانی‌خوانی سازگار نیست. تلفن یا نشانی را بررسی کنید.',
      'dash.orders.error.409': 'این سفارش دیگر اجازهٔ تغییر اطلاعات تحویل ندارد.',
      'dash.orders.error.429': 'تلاش برای ذخیرهٔ نشانی بیش از حد مجاز است؛ کمی بعد دوباره امتحان کنید.'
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
      'dash.rel.days': '{n} days ago',
      'dash.money.toman': ' Toman',
      'dash.auction.title': 'Auctions',
      'dash.auction.sub': 'Auctions you can enter, the entries you hold, the costs on record and your final invoice.',
      'dash.auction.openTitle': 'Open for entry',
      'dash.auction.openEmpty': 'No auction is open for entry right now.',
      'dash.auction.myTitle': 'Your entries',
      'dash.auction.myEmpty': 'You have not entered any auction yet.',
      'dash.auction.emptyLink': 'Browse the catalogue',
      'dash.auction.reload': 'Refresh status',
      'dash.auction.join': 'Enter this auction',
      'dash.auction.detail': 'Details and costs',
      'dash.auction.bid': 'Place a bid',
      'dash.auction.bidLabel': 'Bid amount (Toman)',
      'dash.auction.bidSubmit': 'Submit bid',
      'dash.auction.bidCancel': 'Cancel',
      'dash.auction.bidHint': 'The minimum here is {min}, and each bid must go up by {step}.',
      'dash.auction.bidHintNoStep': 'The minimum here is {min}.',
      'dash.auction.bidInvalid': 'The amount must be a whole number greater than zero.',
      'dash.auction.bidPlaced': 'Your bid was recorded: {amount}',
      'dash.auction.bidReplayed': 'This bid was already recorded; the amount on record stays {amount}.',
      'dash.auction.error.400': 'That amount does not fit this auction’s bid rules.',
      'dash.auction.error.409': 'This auction is not accepting bids, or your entry is not active yet.',
      'dash.auction.joinDone': 'Your entry is recorded. The entry fee is {fee} and the deposit is {deposit}. You can bid once the Owner records the payment.',
      'dash.auction.pendingDeposit': 'Awaiting deposit',
      'dash.auction.fact.state': 'State',
      'dash.auction.fact.closes': 'Closes',
      'dash.auction.fact.min': 'Minimum bid',
      'dash.auction.fact.top': 'Highest bid',
      'dash.auction.fact.bids': 'Bids placed',
      'dash.auction.fact.entry': 'Entry fee paid',
      'dash.auction.fact.deposit': 'Deposit held',
      'dash.auction.fact.depositStatus': 'Deposit status',
      'dash.auction.fact.part': 'Entry status',
      'dash.auction.fact.yourTop': 'Your highest bid',
      'dash.auction.fact.yourBids': 'Your bids',
      'dash.auction.fact.tariff': 'Fee tariff',
      'dash.auction.leading': 'You are leading',
      'dash.auction.costsTitle': 'What taking part costs',
      'dash.auction.entryFee': 'Entry fee',
      'dash.auction.entryFeeNote': 'Non-refundable, and never deducted from the hammer price.',
      'dash.auction.deposit': 'Deposit',
      'dash.auction.depositNote': 'Credited to your invoice if you win.',
      'dash.auction.buyerFee': 'Buyer fee',
      'dash.auction.buyerFeePercent': '{rate}% of the hammer price',
      'dash.auction.shipping': 'Shipping',
      'dash.auction.shippingBuyer': 'Paid by the buyer',
      'dash.auction.shippingSeller': 'Paid by the seller',
      'dash.auction.shippingNone': 'Not assigned',
      'dash.auction.shippingEstimate': 'Estimate; confirmed before invoicing.',
      'dash.auction.payableNow': 'Payable to enter',
      'dash.auction.decisionNote': 'The highest bid alone does not decide a winner. Once the lot closes, the Owner reviews the proposal and decides.',
      'dash.auction.settlementTitle': 'Your settlement',
      'dash.auction.settlementNone': 'No settlement has been computed for you yet.',
      'dash.auction.settlement.stage': 'Settlement stage',
      'dash.auction.settlement.payable': 'Payable',
      'dash.auction.settlement.refundable': 'Refundable',
      'dash.auction.settlement.invoice': 'Final invoice',
      'dash.auction.settlement.invoiceYes': 'Issued',
      'dash.auction.settlement.invoiceNo': 'Not issued',
      'dash.auction.settlement.record': 'Record reference',
      'dash.auction.settlement.computed': 'Computed',
      'dash.auction.settlement.engine': 'Fee engine version',
      'dash.auction.reconcile.ok': 'The record matches the money ledger.',
      'dash.auction.reconcile.issue': 'A mismatch is recorded for this settlement; please contact support.',
      'dash.auction.state.draft': 'Draft',
      'dash.auction.state.scheduled': 'Scheduled',
      'dash.auction.state.open': 'Open',
      'dash.auction.state.closed': 'Closed',
      'dash.auction.state.decision': 'Awaiting owner decision',
      'dash.auction.state.confirmed': 'Confirmed',
      'dash.auction.state.rejected': 'Rejected',
      'dash.auction.state.cancelled': 'Cancelled',
      'dash.auction.state.defaulted': 'In default',
      'dash.auction.state.preEntry': 'Before entry',
      'dash.auction.state.proposed': 'Winner proposed',
      'dash.auction.state.notWinner': 'Not the winner',
      'dash.auction.state.unknown': 'Unknown',
      'dash.auction.part.pending': 'Entry recorded',
      'dash.auction.part.active': 'Entry active',
      'dash.auction.part.withdrawn': 'Withdrawn',
      'dash.auction.part.disqualified': 'Disqualified',
      'dash.auction.dep.none': 'No deposit yet',
      'dash.auction.dep.held': 'Deposit held',
      'dash.auction.dep.credited': 'Credited to invoice',
      'dash.auction.dep.refunded': 'Refunded',
      'dash.auction.dep.capture_pending': 'Payment awaiting record',
      'dash.orders.title': 'My orders',
      'dash.orders.sub': 'Orders the owner created for the confirmed winner of an auction, with their preparation, dispatch and delivery status.',
      'dash.orders.empty': 'You have no orders yet.',
      'dash.orders.reload': 'Refresh status',
      'dash.orders.open': 'Details and tracking',
      'dash.orders.hasDelivery': 'Delivery details saved',
      'dash.orders.trackingChip': 'Tracking',
      'dash.orders.referenceChip': 'Order id',
      'dash.orders.revision': 'revision {n}',
      'dash.orders.state.created': 'Order created',
      'dash.orders.state.preparing': 'Being prepared',
      'dash.orders.state.shipped': 'Dispatched',
      'dash.orders.state.delivered': 'Delivered',
      'dash.orders.state.cancelled': 'Cancelled',
      'dash.orders.state.unknown': 'Unknown',
      'dash.orders.event.created': 'Order created',
      'dash.orders.event.delivery': 'Delivery details saved',
      'dash.orders.event.preparing': 'Preparation started',
      'dash.orders.event.shipped': 'Handed to the carrier',
      'dash.orders.event.delivered': 'Delivery confirmed',
      'dash.orders.event.cancelled': 'Order cancelled',
      'dash.orders.event.unknown': 'Event',
      'dash.orders.actor.owner': 'Owner',
      'dash.orders.actor.customer': 'You',
      'dash.orders.actor.system': 'System',
      'dash.orders.actor.unknown': 'Unknown',
      'dash.orders.fact.created': 'Created',
      'dash.orders.fact.updated': 'Last updated',
      'dash.orders.fact.shipped': 'Dispatched at',
      'dash.orders.fact.delivered': 'Delivered at',
      'dash.orders.fact.carrier': 'Carrier',
      'dash.orders.fact.tracking': 'Tracking code',
      'dash.orders.fact.reason': 'Cancellation reason',
      'dash.orders.historyTitle': 'Order history',
      'dash.orders.historyEmpty': 'No events are recorded for this order yet.',
      'dash.orders.deliveryTitle': 'Delivery details',
      'dash.orders.deliveryNone': 'You have not saved an address yet. You can add one before the parcel is dispatched.',
      'dash.orders.deliveryMissing': 'No delivery details were saved for this order and the window for adding them has passed.',
      'dash.orders.deliveryErased': 'The delivery details for this order were erased on {at} and are no longer stored anywhere.',
      'dash.orders.deliveryEditable': 'You can still correct these details until the parcel is dispatched.',
      'dash.orders.deliveryFrozen': 'The parcel has been dispatched; the saved address can no longer be changed.',
      'dash.orders.editDelivery': 'Add or edit delivery details',
      'dash.orders.deliveryLocked': 'Delivery details can no longer be edited',
      'dash.orders.deliveryFor': 'Delivery details for “{lot}”',
      'dash.orders.name': 'Recipient name',
      'dash.orders.phone': 'Mobile phone',
      'dash.orders.address': 'Full address',
      'dash.orders.postal': 'Postal code',
      'dash.orders.city': 'City',
      'dash.orders.note': 'Note for the parcel',
      'dash.orders.privacy': 'These details are stored for this order only, never shown in the order list, and cannot be changed once the parcel is dispatched.',
      'dash.orders.deliverySubmit': 'Save delivery details',
      'dash.orders.deliveryCancel': 'Close',
      'dash.orders.error.incomplete': 'Recipient name, phone and a complete address are required.',
      'dash.orders.error.400': 'These details do not pass the address rules. Check the phone number or the address.',
      'dash.orders.error.409': 'This order no longer accepts changes to its delivery details.',
      'dash.orders.error.429': 'Too many attempts to save the address. Please try again in a little while.'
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
