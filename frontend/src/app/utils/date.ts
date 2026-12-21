const defaultDateOptions: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "short",
  day: "numeric",
};

const INVALID_DATE_FALLBACK = "—";

export function formatDate(
  iso: string,
  locale: string,
  options: Intl.DateTimeFormatOptions = defaultDateOptions,
): string {
  if (!iso) {
    return INVALID_DATE_FALLBACK;
  }

  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return INVALID_DATE_FALLBACK;
  }

  return new Intl.DateTimeFormat(locale, options).format(date);
}
