// Equality-only numbers and short, keyed labels may enter the platform. Do not
// confuse a UUID, an ISO timestamp, a digest, or a numeric counter with a phone.
export const looksLikeNumber = (s) =>
  typeof s === 'string' &&
  !/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(s) &&
  /(?:^|[^\w-])\+?\d(?:[ ()-]?\d){8,14}(?![\w-])/.test(s);
