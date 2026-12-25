// UPI IDs (VPAs, e.g. dora.d@okhdfc) are personal data: they identify the
// payer's bank account. We keep only a masked form, enough for the payer to
// recognise "yes, that was my account" in their history:
//   dora.d@okhdfc -> do***@okhdfc
// The bank handle after @ stays (it is not personal), the name part is cut
// to its first two characters (one if it is very short).

export function maskVpa(vpa: string | null | undefined): string | null {
  if (!vpa) return null;
  const at = vpa.lastIndexOf("@");
  if (at <= 0) return "***"; // not a recognisable VPA: keep nothing of it
  const local = vpa.slice(0, at);
  const handle = vpa.slice(at + 1);
  const keep = local.length <= 3 ? 1 : 2;
  return `${local.slice(0, keep)}***@${handle}`;
}
