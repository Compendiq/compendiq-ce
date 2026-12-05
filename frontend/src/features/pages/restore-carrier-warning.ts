/**
 * The words of the Version History restore toast when a version restored to Confluence may lack
 * details Confluence held for it (#2146): macro options, emoticons and link targets that a version
 * saved by a sync before v0.10.0 does not carry.
 */
import type { RestoreCarrierWarning } from '@compendiq/contracts';

// What a version saved by an older sync may be missing, in the user's words (#2146).
const CARRIER_DETAIL_LABELS: Record<RestoreCarrierWarning['details'][number]['kind'], string> = {
  'macro.code': 'code block titles and options',
  'macro.status': 'status options',
  'macro.toc': 'table of contents options',
  link: 'link targets',
  emoticon: 'emoticons',
};

// Why the restore could not check the version against Confluence. A reason this build does not
// know (a newer backend) falls through to the sentence that claims least.
const UNVERIFIED_REASONS: Partial<Record<RestoreCarrierWarning['reason'], string>> = {
  no_provenance: 'This version was saved without a record of its Confluence source, so it could not be checked.',
  provenance_mismatch: 'This saved version differs from what Confluence holds for it, so nothing was added to it.',
  evidence_unavailable: 'Confluence’s copy of this version could not be read.',
  evidence_unreadable: 'Confluence’s copy of this version could not be used to check it.',
  too_large: 'This version is too large to check against Confluence.',
  unsupported_content: 'A version with a draw.io diagram cannot be checked against Confluence.',
};

/** Important, because the toast's rich-colour rule sets the description's colour with four attribute selectors. */
export const RESTORE_WARNING_DESCRIPTION_CLASS = 'text-foreground!';

const UNVERIFIED_CONSEQUENCE =
  'It was restored exactly as saved. If an older sync left out macro options, emoticons or link targets, they are missing; compare the page in Confluence.';

/**
 * The second line of the restore toast when the restored version may lack details Confluence
 * held for it (#2146). `partial` names what was left out and how many; `unverified` names no
 * kind and no count, because nothing is known about what, if anything, is missing.
 */
export function restoreCarrierWarningText(warning: RestoreCarrierWarning): string {
  if (warning.status === 'partial') {
    // A kind this build does not know (a newer backend) is still counted, under a plain name.
    const labels: Record<string, string | undefined> = CARRIER_DETAIL_LABELS;
    const left = warning.details
      .map(({ kind, count }) => `${labels[kind] ?? 'other details'} (${count})`)
      .join(', ');
    return `Some details Confluence holds for this version could not be matched to it and were left as saved: ${left}. Check them in Confluence.`;
  }
  const reason = UNVERIFIED_REASONS[warning.reason] ?? 'This version could not be checked against Confluence.';
  return `${reason} ${UNVERIFIED_CONSEQUENCE}`;
}
