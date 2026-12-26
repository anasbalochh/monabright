/**
 * What is wrong with an approved summary, in words the agent can act on.
 *
 * The validator names a field the way the code does; the person reading this
 * is on the page with the labels "State" and "Website" in front of them.
 */
const SAY: Record<string, string> = {
  'business.legalName': 'Enter your legal business name.',
  'business.entityType': 'Choose the type of business.',
  'business.addressLine1': 'Enter your street address.',
  'business.city': 'Enter your city.',
  'business.state': 'Enter the state as two letters, for example TX.',
  'business.postalCode': 'Enter your ZIP code.',
  'business.website': 'That website address does not look right. Write it like yoursite.com, or leave it empty for now.',
  'business.contactName': 'Enter your name.',
  'business.email': 'Enter your email address, for example name@example.com.',
  'business.phone': 'Enter your mobile number.',
};

/** Not on this page's form: it came from the conversation. */
const FROM_SAGE = 'Sage did not catch part of what you told her. Go back to her and say it again.';
const TO_BUILD = 'Sage did not catch part of what to build. Go back to her and say it again, or remove it from the summary.';

export function summaryProblems(issues: { path: (string | number)[] }[]): string[] {
  return [
    ...new Set(issues.map(({ path }) => SAY[path.slice(0, 2).join('.')] ?? (path[0] === 'requested' ? TO_BUILD : FROM_SAGE))),
  ];
}
