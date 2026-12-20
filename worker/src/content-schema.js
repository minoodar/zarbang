// The editable public copy, declared once and used by three places: the admin write validation, the admin panel
// form, and the public read filter. Every key here is an existing `i18n.js` dictionary key, which means an unset or
// empty override always falls back to the shipped copy and this feature can never leave a page without text.
//
// Deliberately excluded: strings composed with `{placeholder}` values (`visitor.toggle`, `card.view`,
// `product.ariaStatus`, `visitor.toggleInit`), accessibility-only labels, the payment and account surfaces (they are
// not one of the two public pages), and purely decorative fragments (`how.stepNNumber`, `currency.toman`).

export const CONTENT_LANGUAGES = Object.freeze(['fa', 'en']);
export const CONTENT_SETTING_KEYS = Object.freeze({ fa: 'public_content_fa', en: 'public_content_en' });
// A stored blob is a bounded document, not an open-ended string: it is re-parsed on every public page view.
export const CONTENT_MAX_BLOB_LENGTH = 60000;

function field(key, label, options = {}) {
  return Object.freeze({
    key,
    label,
    max: options.max || 160,
    multiline: options.multiline === true,
    shared: options.shared === true
  });
}

function section(id, label, fields) {
  return Object.freeze({ id, label, fields: Object.freeze(fields) });
}

const HOW_STEPS = Object.freeze(['کاوش', 'ورود', 'انتظار', 'ادامه']);
const PERSIAN_DIGITS = Object.freeze(['۱', '۲', '۳', '۴']);

export const CONTENT_PAGES = Object.freeze([
  Object.freeze({
    id: 'main',
    label: 'صفحهٔ اصلی سایت',
    sections: Object.freeze([
      section('meta', 'عنوان صفحه و توضیح متا', [
        field('meta.homeTitle', 'عنوان تب مرورگر', { max: 160 }),
        field('meta.homeDescription', 'توضیح متا (description)', { max: 320, multiline: true })
      ]),
      section('brand', 'برند و راهنمای اسکرول', [
        field('brand.name', 'نام برند', { max: 80 }),
        field('landing.scroll', 'متن راهنمای اسکرول', { max: 120 })
      ]),
      section('products', 'بخش مجموعه (محصولات)', [
        field('products.eyebrow', 'سرتیتر کوچک بخش', { max: 80 }),
        field('products.title', 'تیتر بخش', { max: 120 }),
        field('products.description', 'توضیح بخش', { max: 600, multiline: true }),
        field('products.joinCta', 'برچسب دکمهٔ پیوستن', { max: 80 })
      ]),
      section('join', 'بخش مشارکت و فرم پیش‌نمایش', [
        field('join.eyebrow', 'سرتیتر کوچک بخش', { max: 80 }),
        field('join.title', 'تیتر بخش', { max: 120 }),
        field('join.description', 'توضیح بخش', { max: 600, multiline: true }),
        field('join.name', 'برچسب فیلد نام', { max: 60 }),
        field('join.email', 'برچسب فیلد رایانامه', { max: 60 }),
        field('join.phone', 'برچسب فیلد تلفن', { max: 60 }),
        field('join.address', 'برچسب فیلد نشانی پستی', { max: 60 }),
        field('join.contactLegend', 'عنوان گروه روش تماس', { max: 80 }),
        field('join.contactEmail', 'گزینهٔ رایانامه', { max: 40 }),
        field('join.contactPhone', 'گزینهٔ تلفن', { max: 40 }),
        field('join.messageInitial', 'پیام اولیهٔ زیر فرم', { max: 400, multiline: true }),
        field('join.invalidMessage', 'پیام خطای اعتبارسنجی', { max: 400, multiline: true }),
        field('join.previewMessage', 'پیام پیش‌نمایش', { max: 400, multiline: true }),
        field('join.submit', 'برچسب دکمهٔ ثبت فرم', { max: 80 })
      ]),
      section('how', 'بخش چگونه کار می‌کند', [
        field('how.eyebrow', 'سرتیتر کوچک بخش', { max: 80 }),
        field('how.title', 'تیتر بخش', { max: 120 }),
        ...HOW_STEPS.map((name, index) => field('how.step' + (index + 1) + 'Title', 'تیتر مرحلهٔ ' + PERSIAN_DIGITS[index] + ' (' + name + ')', { max: 80 })),
        ...HOW_STEPS.map((name, index) => field('how.step' + (index + 1) + 'Body', 'متن مرحلهٔ ' + PERSIAN_DIGITS[index] + ' (' + name + ')', { max: 300, multiline: true }))
      ]),
      section('catalog', 'برچسب‌های کارت و جزئیات محصول', [
        field('product.sampleLabel', 'برچسب نمونهٔ خیالی', { max: 60 }),
        field('product.auctionLabel', 'برچسب شیء مزایده', { max: 60 }),
        field('product.artSampleLabel', 'برچسب نمونهٔ هنری', { max: 80 }),
        field('product.artAuctionLabel', 'برچسب شیء هنری مزایده', { max: 80 }),
        field('status.notOpen', 'وضعیت: باز نشده', { max: 60 }),
        field('status.ended', 'وضعیت: پایان‌یافته', { max: 60 }),
        field('status.open', 'وضعیت: فهرست‌شده', { max: 80 }),
        field('status.notScheduled', 'وضعیت: زمان‌بندی نشده', { max: 60 }),
        field('card.basePrice', 'برچسب قیمت پایه', { max: 60 }),
        field('card.entryFee', 'برچسب هزینهٔ شرکت', { max: 60 }),
        field('card.viewDetails', 'پیوند مشاهدهٔ جزئیات', { max: 60 }),
        field('catalog.empty', 'پیام خالی بودن فهرست', { max: 300, multiline: true }),
        field('detail.status', 'جزئیات: برچسب وضعیت', { max: 60 }),
        field('detail.basePrice', 'جزئیات: برچسب قیمت پایه', { max: 60 }),
        field('detail.entryFee', 'جزئیات: برچسب هزینهٔ شرکت', { max: 60 }),
        field('detail.opens', 'جزئیات: برچسب بازگشایی', { max: 60 }),
        field('detail.closes', 'جزئیات: برچسب بسته‌شدن', { max: 60 }),
        field('detail.sampleStatus', 'جزئیات: وضعیت نمونهٔ خیالی', { max: 80 }),
        field('detail.sampleNote', 'جزئیات: یادداشت نمونهٔ خیالی', { max: 400, multiline: true }),
        field('detail.connectedNote', 'جزئیات: یادداشت اتصال', { max: 400, multiline: true }),
        field('detail.localCheckout', 'جزئیات: دکمهٔ پرداخت آزمایشی', { max: 80 }),
        field('detail.localFinePrint', 'جزئیات: پاورقی پرداخت آزمایشی', { max: 400, multiline: true }),
        field('detail.entriesSoon', 'جزئیات: ثبت‌نام به‌زودی', { max: 80 }),
        field('detail.back', 'جزئیات: پیوند بازگشت', { max: 80 })
      ]),
      section('visitor', 'آمار بازدیدکننده', [
        field('visitor.regionLabel', 'برچسب ناحیهٔ آمار', { max: 80 }),
        field('visitor.onlineHidden', 'برچسب بازدیدکنندهٔ آنلاین', { max: 80 }),
        field('visitor.loading', 'پیام بارگذاری آمار', { max: 120 }),
        field('visitor.active', 'برچسب بازدیدکنندهٔ فعال', { max: 120 }),
        field('visitor.unique', 'برچسب بازدیدکنندهٔ یکتا', { max: 120 }),
        field('visitor.unavailable', 'پیام در دسترس نبودن آمار', { max: 120 }),
        field('visitor.expand', 'کنش گسترش آمار', { max: 80 }),
        field('visitor.collapse', 'کنش بستن آمار', { max: 80 })
      ]),
      section('footer', 'پاورقی صفحهٔ اصلی', [
        field('footer.how', 'پیوند چگونه کار می‌کند', { max: 60 }),
        field('footer.rules', 'پیوند قوانین', { max: 60 }),
        field('footer.terms', 'پیوند قوانین (پیش‌نویس)', { max: 60 }),
        field('footer.privacy', 'پیوند حریم خصوصی', { max: 60 }),
        field('footer.refunds', 'پیوند بازپرداخت‌ها', { max: 60 }),
        field('footer.contact', 'پیوند تماس', { max: 60 }),
        field('footer.account', 'پیوند حساب کاربری', { max: 60 }),
        field('footer.placeholderText', 'متن جای‌نگهدار بخش‌ها', { max: 200, multiline: true })
      ])
    ])
  }),
  Object.freeze({
    id: 'notice',
    label: 'صفحهٔ به‌زودی',
    sections: Object.freeze([
      section('meta', 'عنوان صفحه و توضیح متا', [
        field('meta.noticeTitle', 'عنوان تب مرورگر', { max: 160 }),
        field('meta.noticeDescription', 'توضیح متا (description)', { max: 320, multiline: true })
      ]),
      section('headline', 'تیتر و توضیح اعلام', [
        field('notice.indexEyebrow', 'سرتیتر کوچک در صفحهٔ اصلی', { max: 80, shared: true }),
        field('notice.eyebrow', 'سرتیتر کوچک در صفحهٔ به‌زودی', { max: 80 }),
        field('notice.title', 'تیتر اصلی اعلام', { max: 160 }),
        field('notice.description', 'توضیح اعلام', { max: 1200, multiline: true })
      ]),
      section('notes', 'یادداشت‌ها و وضعیت', [
        field('notice.note1', 'یادداشت ۱', { max: 200, multiline: true }),
        field('notice.note2', 'یادداشت ۲', { max: 200, multiline: true }),
        field('notice.note3', 'یادداشت ۳', { max: 200, multiline: true }),
        field('notice.status', 'پیام وضعیت ثبت‌نام و پرداخت', { max: 600, multiline: true })
      ]),
      section('orbit', 'برچسب‌های مدار', [
        field('notice.tag', 'برچسب زیر نام برند', { max: 80 }),
        field('notice.orbit1', 'برچسب مدار ۱', { max: 60 }),
        field('notice.orbit2', 'برچسب مدار ۲', { max: 60 }),
        field('notice.orbit3', 'برچسب مدار ۳', { max: 60 })
      ]),
      section('shared', 'برند، خدمات و پاورقی مشترک', [
        field('service.voidGalaxy', 'پیوند Void Galaxy', { max: 60, shared: true }),
        field('service.chromeExtension', 'پیوند افزونهٔ Chrome', { max: 60, shared: true }),
        field('terms.link', 'پیوند قوانین (پیش‌نویس)', { max: 60, shared: true }),
        field('footer.admin', 'پیوند دسترسی مدیر', { max: 60, shared: true }),
        field('footer.note', 'یک‌خط پاورقی', { max: 160, shared: true })
      ]),
      // Only the notice labels its owner entry as a preview, and it is a text field: the destination stays the shipped
      // login route in coming-soon.html, so an edit here can rename the entry but never redirect or remove it.
      section('entry', 'ورود مدیر در صفحهٔ به‌زودی', [
        field('notice.ownerPreview', 'برچسب پیوند نمایش ویژه مدیر', { max: 60 })
      ])
    ])
  })
]);

export const CONTENT_FIELDS = Object.freeze(
  CONTENT_PAGES.flatMap((page) => page.sections.flatMap((group) => group.fields.map((item) => Object.freeze({
    key: item.key,
    label: item.label,
    max: item.max,
    multiline: item.multiline,
    shared: item.shared,
    page: page.id,
    pageLabel: page.label,
    section: group.id,
    sectionLabel: group.label
  }))))
);

const FIELD_BY_KEY = new Map(CONTENT_FIELDS.map((item) => [item.key, item]));

export function contentField(key) {
  return FIELD_BY_KEY.get(key) || null;
}

export const CONTENT_KEYS = Object.freeze(CONTENT_FIELDS.map((item) => item.key));

// The panel is built from this shape, so a field can only appear in the admin form if the API accepts it.
export function contentSchema() {
  return CONTENT_PAGES.map((page) => ({
    id: page.id,
    label: page.label,
    sections: page.sections.map((group) => ({
      id: group.id,
      label: group.label,
      fields: group.fields.map((item) => ({
        key: item.key,
        label: item.label,
        max: item.max,
        multiline: item.multiline,
        shared: item.shared
      }))
    }))
  }));
}

// Read-side projection. It never throws: a stored blob is a document the owner wrote earlier, and a schema that has
// since grown stricter must fall back to the shipped copy for the affected field rather than break the public page.
export function filterContentMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const clean = {};
  for (const [key, text] of Object.entries(value)) {
    const item = FIELD_BY_KEY.get(key);
    if (!item || typeof text !== 'string') continue;
    const trimmed = text.trim();
    if (trimmed && trimmed.length <= item.max) clean[key] = trimmed;
  }
  return clean;
}
