/**
 * Who may do what.
 *
 * Roles exist in the schema already (memberships.role). This is the table that
 * gives them meaning, and it is deliberately a table rather than a scattering
 * of `if (role === 'owner')` — when someone asks "what can a member actually
 * do", the answer should be readable in one place rather than reconstructed
 * from twenty call sites.
 *
 * The split follows the product rather than a generic CRUD ladder. The line
 * that matters is not read-vs-write, it is: who can change what the system
 * does to other people. Anyone can work a lead. Changing the follow-up that
 * texts a thousand contacts, or the consent wording a carrier will audit, is
 * a different kind of act.
 */

export const ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export type Capability =
  /** See contacts, the board, the dashboard. */
  | 'read'
  /** Add and move leads, log activity — the daily work. */
  | 'work_leads'
  /** Run the Coach and apply a build. Changes what the system does. */
  | 'build'
  /** Edit sequences and consent wording. Carrier-visible. */
  | 'edit_messaging'
  /** Connect the WFG back office. Touches an agent's whole book. */
  | 'connect_data_source'
  /** Invite and remove people, change roles. */
  | 'manage_members'
  /** Billing, and deleting the org. */
  | 'manage_billing';

const MATRIX: Record<Role, Capability[]> = {
  owner: [
    'read',
    'work_leads',
    'build',
    'edit_messaging',
    'connect_data_source',
    'manage_members',
    'manage_billing',
  ],
  // Everything operational, but not the company's money and not the ability
  // to remove the owner.
  admin: ['read', 'work_leads', 'build', 'edit_messaging', 'connect_data_source', 'manage_members'],
  // A producer working their leads. Deliberately cannot rebuild the CRM or
  // edit the messages that go out under the business's own registration.
  member: ['read', 'work_leads'],
  viewer: ['read'],
};

export function can(role: Role, capability: Capability): boolean {
  return MATRIX[role].includes(capability);
}

/** Every capability a role has. Useful for sending to the browser once. */
export function capabilitiesOf(role: Role): Capability[] {
  return [...MATRIX[role]];
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/**
 * The last owner cannot be demoted or removed.
 *
 * An org with no owner has no one who can restore one — support would have to
 * do it by hand in the database, which is exactly the manual work this product
 * exists to remove.
 */
export function wouldOrphanOrg(
  members: { userId: string; role: Role }[],
  changing: { userId: string; to: Role | 'removed' },
): boolean {
  const owners = members.filter((m) => m.role === 'owner');
  const isLastOwner = owners.length === 1 && owners[0]!.userId === changing.userId;
  return isLastOwner && changing.to !== 'owner';
}
