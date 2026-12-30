export const billTerms = [
  'Goods once sold will not be taken back.',
  'Sold goods will be exchanged within 2-3 days.',
  'Subject to Himmatnagar Jurisdiction only.',
  'Follow us on Facebook & Instagram for latest updates.'
] as const;

export const billSignoff = 'E. & O.E.';
export const billTermsText = ['Terms & Conditions', ...billTerms, billSignoff].join('\n');
