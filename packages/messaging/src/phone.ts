/**
 * Phone numbers as a carrier wants them.
 *
 * Contacts keep the number the way it was typed, "(913) 555-0125" or
 * "9135550125", because that is what the owner entered and what they will
 * search for. Twilio takes only E.164, "+19135550125", and refuses anything
 * else, so the number is put in that form at the edge, where it leaves for the
 * carrier and where a reply comes back in.
 *
 * US numbers only, like the product: ten digits are given the +1 country code.
 * Anything already starting with + is kept as the international number it is.
 */
export function toE164(raw: string | null | undefined): string | null {
  const typed = (raw ?? '').trim();
  if (!typed) return null;
  if (typed.startsWith('+')) {
    const digits = typed.slice(1).replace(/\D/g, '');
    return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  }
  const digits = typed.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}

/**
 * Area codes that are not on Eastern time, by the time zone they keep.
 *
 * A code that covers two is under the one most of its people live in. It is
 * where the number was given out, which is the best there is to go on until
 * somebody says otherwise.
 */
const ZONES: [zone: string, codes: string][] = [
  [
    'America/Chicago',
    '205 210 214 217 218 219 224 225 228 235 251 254 256 262 270 274 281 308 309 312 314 316 318 319 ' +
    '320 325 327 331 334 337 346 353 361 364 402 405 409 414 417 430 432 447 448 464 469 479 501 504 ' +
    '507 512 515 531 534 539 557 563 572 573 580 601 605 608 612 615 618 620 629 630 636 641 651 659 ' +
    '660 662 682 701 708 712 713 715 726 730 731 737 763 769 773 779 785 806 815 816 817 830 832 847 ' +
    '850 870 872 901 903 913 918 920 931 936 938 940 945 952 956 972 975 979 985',
  ],
  ['America/Denver', '303 307 385 406 435 505 575 719 720 748 801 915 970 983'],
  ['America/Boise', '208 986'],
  ['America/Phoenix', '480 520 602 623 928'],
  [
    'America/Los_Angeles',
    '206 209 213 253 279 323 341 350 360 369 408 415 424 425 442 458 503 509 510 530 541 559 562 564 ' +
    '619 626 628 650 657 661 669 702 707 714 725 738 747 760 775 805 818 820 831 840 858 909 916 925 ' +
    '949 951 971',
  ],
  ['America/Anchorage', '907'],
  ['Pacific/Honolulu', '808'],
  ['America/Puerto_Rico', '340 787 939'],
  ['Pacific/Guam', '671'],
];
const ZONE_OF = new Map(ZONES.flatMap(([zone, codes]) => codes.split(' ').map((code) => [code, zone] as const)));

/**
 * The time zone a US number belongs to, or null when it is not one.
 *
 * Every contact was kept as New York's, so "no texts before 8 am their time"
 * let one go to California at five in the morning.
 */
export function zoneFor(phone: string | null | undefined): string | null {
  const code = /^\+1(\d{3})\d{7}$/.exec(toE164(phone) ?? '')?.[1];
  return code ? (ZONE_OF.get(code) ?? 'America/New_York') : null;
}

/**
 * The ways a US number is commonly typed, for finding the contact a reply
 * came from without scanning every contact. A number typed some other way is
 * still found by the slower comparison the caller falls back to.
 */
export function typedForms(e164: string): string[] {
  const d = e164.replace(/\D/g, '');
  const ten = d.length === 11 && d.startsWith('1') ? d.slice(1) : null;
  if (!ten) return [e164];
  const [a, b, c] = [ten.slice(0, 3), ten.slice(3, 6), ten.slice(6)];
  return [
    e164,
    d,
    ten,
    `(${a}) ${b}-${c}`,
    `(${a})${b}-${c}`,
    `${a}-${b}-${c}`,
    `${a}.${b}.${c}`,
    `${a} ${b} ${c}`,
    `+1 ${a} ${b} ${c}`,
    `+1 (${a}) ${b}-${c}`,
    `+1-${a}-${b}-${c}`,
    `1-${a}-${b}-${c}`,
  ];
}
