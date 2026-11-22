// Plain structured copy, not HTML. Only public operator facts and the bounded
// settings projection may enter these templates. No tenant values or free-form
// profile/billing instructions are read. Add a locale alongside en, not inline.
import { policyText } from '../billing/rules.js';
export const titles = Object.freeze({
  terms: 'Terms of Service',
  privacy: 'Privacy Policy',
  cookies: 'Cookie Policy',
  aup: 'Acceptable Use Policy',
  refunds: 'Refund and Cancellation Policy',
  dpa: 'Data Processing Addendum',
  subprocessors: 'Subprocessors',
});
// Only a published vN has a permanent URL; development template labels do not.
export const urlFor = (key, version) =>
  `/platform/legal/${key}${/^v[1-9]\d*$/.test(version) ? '/' + version : ''}`;
export const factKeys = [
  'COMPANY_NAME',
  'ADDRESS',
  'CONTACT_EMAIL',
  'PRIVACY_CONTACT',
  'GOVERNING_LAW',
  'JURISDICTION',
  'LIABILITY_CAP',
  'REFUND_RULES',
  'TAX_WORDING',
  'INCIDENT_NOTICE',
  'BACKUP_AGEING',
  'PROCESSING_LOCATIONS',
  'TRANSFER_SAFEGUARDS',
  'SUBPROCESSOR_NOTICE',
  'HOSTING_PROVIDER',
  'EMAIL_PROVIDER',
  'DATABASE_PROVIDER',
];
export const marker = (k) => `[[${k}]]`;
export function english(f, c) {
  const identity = `${f.COMPANY_NAME}, ${f.ADDRESS}. Service contact: ${f.CONTACT_EMAIL}. Privacy requests: ${f.PRIVACY_CONTACT}.`;
  const transfers = `Processing locations: ${f.PROCESSING_LOCATIONS}. Applicable safeguards for transfers: ${f.TRANSFER_SAFEGUARDS}.`;
  const cancellation = `Cancellation takes effect at the end of the term (or on cancellation if it already ended). There is no paid grace after cancellation. With subscription billing enabled, the current cancellation schedule allows ${c.retention} days from effective cancellation before pending deletion, then ${c.wait} more days before the deletion job may remove the tenant. Those intervals are recorded at cancellation; a later settings change does not rewrite them. Export before then. A running job, not the clock alone, performs deletion.`;
  const trials = `An eligible new trial lasts ${c.trial} days. A used trial is not renewed by creating a new assistant. Trial expiry pauses service; it does not by itself delete data. When subscription billing is enabled, an expired paid term that has not been canceled has ${c.grace} days of grace before pause.`;
  const billing = c.billing
    ? 'Subscription billing is enabled.'
    : 'Subscription billing is not enabled on this installation. The following billing workflow applies when enabled.';
  const backup = `Tenant database snapshots are pruned on a successful backup/maintenance run; the installation default retention is ${c.backupDays} days and individual tenant settings may differ. Offline copies, manual archives and hosting backups do not disappear with the live account. Their ageing and restore procedures: ${f.BACKUP_AGEING}.`;
  const incident = `Report a suspected breach to ${f.PRIVACY_CONTACT}; do not send passwords, messages or API keys in the initial report. We investigate, contain the incident and contact affected controllers with the known scope, impacts and mitigation as information becomes available. Notification commitments and channel: ${f.INCIDENT_NOTICE}.`;
  return {
    terms: [
      ['Who provides the service', identity],
      [
        'What you are buying',
        'A business-specific AI assistant and its management software, not a human agent or professional adviser. Answers can be wrong. The business owner must verify prices, promises, refunds and decisions, supervise the assistant and offer a route to a person.',
      ],
      [
        'WhatsApp access',
        'Use a number you may operate and follow Meta and WhatsApp business, messaging and template rules as they change. The unofficial linked-device client is not the official Cloud API. WhatsApp may disconnect, limit or ban numbers; neither uninterrupted access nor reinstatement is guaranteed. The official Cloud API has separate account, template, category and pricing requirements.',
      ],
      [
        'Bring your own provider key',
        'You contract with your selected model provider. Its charges, quotas, rate limits and terms apply in addition to the subscription. Some free tiers may use inputs to improve provider services. Review the selected tier before sending customer data.',
      ],
      [
        'Disclosure and acceptable use',
        'Tell end customers they are speaking with AI before they rely on an answer. Use the first-reply disclosure setting or an equivalent notice. An explicit “are you a bot?” question must receive an honest answer. Respect opt-outs and the Acceptable Use Policy.',
      ],
      [
        'Plans and payment',
        `${billing} Check the quoted currency, price, tax and plan revision before paying. A new catalog revision is not a retroactive change to a settled invoice. See Refund and Cancellation Policy.`,
      ],
      [
        'Support, suspension and termination',
        `Support at ${f.CONTACT_EMAIL} is best effort unless agreed otherwise in writing. Access may be suspended for abuse, nonpayment, provider restrictions or a security incident. Stopping replies is not the same as erasing an account. Request export and follow the cancellation or account deletion procedure.`,
      ],
      [
        'Risk and governing terms',
        `Proposed limit and exceptions to liability: ${f.LIABILITY_CAP}. Governing law: ${f.GOVERNING_LAW}. Jurisdiction and dispute forum: ${f.JURISDICTION}. Mandatory rights are not waived by this template.`,
      ],
      [
        'Changes',
        'Each publication has a version, effective date and changelog. Owners must review and affirm material changes before continuing; staff are informed, not asked to bind the business. Older published versions remain accessible.',
      ],
    ],
    privacy: [
      [
        'Who and why',
        `${identity} We administer accounts, authenticate users, provision assistants, meter usage, support customers and review subscription payments. We act as processor for the business’s end-customer data as described in the DPA.`,
      ],
      [
        'Information and recipients',
        'The control plane handles account email, password hashes, plan and billing records, proof uploads, settings, encrypted provider-key envelopes, operational audit entries and masked reporting dimensions. Tenant workers keep conversation and contact history separately. Requested inference or speech features may send content to their selected provider. See Subprocessors.',
      ],
      [
        'Consent evidence',
        'We record document versions, acceptance time and a keyed, account-scoped fingerprint, not the raw IP or user-agent in a consent receipt. A fingerprint is pseudonymous, not anonymous.',
      ],
      [
        'Security',
        'Signed, revocable customer sessions, CSRF checks and membership checks protect the control plane. BYOK secrets are encrypted with a version-bound AES-GCM envelope. These measures do not imply that all stored data is encrypted or that a breach is impossible.',
      ],
      [
        'Retention and deletion',
        `${trials} ${cancellation} The worker’s message-body/media purge follows its configured retention and any tighter plan history limit. The installation default without a plan limit is ${c.messageDays ? c.messageDays + ' days' : 'no automatic age-based purge'}; this is not a promise to erase contacts or all records on a timer. Outbound retry material has a separate window (default here: ${c.retryHours} hours). Report imports prune buckets and their replay ledger to the tenant plan’s dashboard window. Subscription payment proof files expire according to their recorded expiry (current setting ${c.proof} days); the purge job must run. On tenant deletion, ${c.retainAccounting ? 'monthly accounting totals without customer identity are retained' : 'optional monthly accounting totals are not retained'}. ${backup}`,
      ],
      [
        'Your requests',
        `Use Your account → Export my data for platform records including acceptances. For account deletion export first, then confirm DELETE within one hour. Linked receipts are erased; non-identifying consent audit events remain. This account export is not a full conversation archive. End customers should contact their business first. For assistance, access, correction, objection or erasure: ${f.PRIVACY_CONTACT}. Applicable exceptions must be reviewed for your jurisdiction.`,
      ],
      ['Transfers and incidents', `${transfers} ${incident}`],
    ],
    cookies: [
      [
        'What is stored',
        'This inventory describes platform HTTP cookies, including operator access. Strictly necessary cookies support sign-in and request integrity. They are host-scoped; HTTPS platform session cookies use the __Host- prefix. Signing out clears the customer cookies.',
      ],
      ...c.cookies.map((x) => [
        x.name,
        `${x.category}. ${x.purpose}. Maximum lifetime: ${x.seconds === null ? 'browser session' : x.seconds + ' seconds'}.`,
      ]),
      [
        'Choices',
        c.analytics
          ? 'Only the separate marketing site offers optional analytics. Accept, reject or change Analytics in Cookie settings. A Global Privacy Control signal means no analytics. Withdrawing stops measurement on that site and removes its measurement cookies. While saving a withdrawal the site may keep a necessary local-storage veto (marketing-withdrawn), removed on success or ignored and cleared on return after 180 days. It contains no visitor identifier.'
          : 'Optional marketing analytics are off. No tracking banner is needed.',
      ],
      [
        'No advertising',
        'Subscriptions fund the service. No advertising scripts, remarketing or ad personalization. No analytics on customer, billing or operator pages.',
      ],
    ],
    aup: [
      [
        'Business use only',
        'Use the assistant for your own authorized business and declared purpose. Do not impersonate people, mislead customers about AI, or use it to make unchecked high-impact decisions.',
      ],
      [
        'Messages and opt-outs',
        'Obtain the permissions required for the audience and channel. Honor stop requests and human handoffs. Do not scrape contacts, send unsolicited bulk messages, harass people or evade blocks.',
      ],
      [
        'Prohibited content',
        'No fraud, unlawful sales, abuse, exploitation, privacy violations or content prohibited by WhatsApp, Meta or the selected model provider. Do not collect unnecessary sensitive information.',
      ],
      [
        'Changing rules and enforcement',
        `Check current business policies and approved template requirements before messaging. A formerly allowed template can be rejected. We may suspend use and investigate reports sent to ${f.CONTACT_EMAIL}.`,
      ],
    ],
    refunds: [
      [
        'What you pay for',
        `${billing} Quotes specify a versioned plan, term, amount and currency. The current invoice tax setting is ${c.taxBps / 100}%. Tax treatment and invoicing: ${f.TAX_WORDING}.`,
      ],
      [
        'How payment is confirmed',
        `No automatic card charges or debits. Manual bank or wallet transfers only; configured method labels: ${c.methods.join(', ') || 'none configured'}. Use the invoice instructions, not this page, for transfer details. Submitting proof starts operator review; it is not confirmation. The operator checks the actual transfer, may ask for more or reject it, and records confirmed amounts. Each confirmed payment has a receipt. Partial payments reduce the balance; a term is granted only when the amount due is settled.`,
      ],
      ['Plan changes and renewals', policyText],
      ['Trials and expiry', trials],
      ['Cancel and export', cancellation],
      [
        'Refunds and reversals',
        `Cancellation is not an automatic refund. Request review at ${f.CONTACT_EMAIL}. Eligibility, time limits and mandatory rights: ${f.REFUND_RULES}. The operator records refunds against confirmed funds in the same currency; the ledger does not send money back. A reversed payment is distinct from a refund and can undo its term grant.`,
      ],
    ],
    dpa: [
      [
        'Parties and instructions',
        `${identity} The business customer determines the purposes and means of processing its end customers’ data (controller). We process it on documented instructions to operate its assistant (processor). Account administration and our own subscription records are separate. The tenant owner accepts this addendum at provisioning.`,
      ],
      [
        'Scope and duration',
        'End customers and business staff may provide contact identifiers, messages, media, inquiries, order or booking details. Processing includes receiving, storing, routing, generating replies and returning/exporting or deleting data. Limit instructions to lawful, necessary processing during the service and agreed retention period.',
      ],
      [
        'Controller responsibilities',
        'Provide notices, identify the lawful basis, honor opt-outs and rights requests, review provider choices and disclose AI use. BYOK may involve a direct provider relationship; assess its terms and free-tier training practices.',
      ],
      [
        'Processor commitments',
        'Limit access to authorized persons under confidentiality obligations. Follow documented instructions, notify the controller of conflicting instructions and assist with access, correction, deletion and security inquiries. Request information for a reasonable audit through the privacy contact; agree scope without exposing another customer.',
      ],
      [
        'Subprocessing and transfers',
        `See the configured Subprocessors list. Notice and objection arrangements: ${f.SUBPROCESSOR_NOTICE}. Require applicable data protection obligations of appointed subprocessors. ${transfers}`,
      ],
      ['Incident response', incident],
      [
        'Return or deletion',
        `Export before deletion. End-of-term pause alone is not erasure. ${cancellation} ${backup}`,
      ],
    ],
    subprocessors: [
      [
        'How to read this list',
        'Infrastructure and conditional recipients are listed by purpose. A selectable BYOK provider is not used by every customer; its contract and role depend on your choice. No tenant names, keys, payment instructions or database endpoints are listed.',
      ],
      ...c.processors,
      ['Changes and questions', `${f.SUBPROCESSOR_NOTICE}. Contact ${f.PRIVACY_CONTACT}. ${transfers}`],
    ],
  };
}
export const locales = { en: english };
