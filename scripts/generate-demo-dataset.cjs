const fs = require('fs');
const path = require('path');

// Test Luhn valid Visa credit card numbers for demonstration:
const testLuhnCards = [
  '4532750000000000',
  '4532750000000000',
  '4012888888881881',
  '4012888888881881',
  '4111111111111111'
];

const categories = ['Electronics', 'Office Supplies', 'Furniture', 'Apparel', 'Industrial'];
const regions = ['North America', 'Europe', 'Asia-Pacific', 'Latin America'];
const segments = ['Consumer', 'Corporate', 'Home Office', 'Enterprise'];

const rows = [];
// Header
rows.push('transaction_id,transaction_date,customer_id,customer_email,payment_card,product_category,region,customer_segment,quantity,unit_price,discount_pct,total_amount,satisfaction_rating,tax_exempt_status,notes');

for (let i = 1; i <= 140; i++) {
  // 1. Transaction ID (mostly unique, insert duplicates at rows 35 and 70)
  let transId = `TXN-2026-${String(i).padStart(4, '0')}`;
  if (i === 35) transId = 'TXN-2026-0012'; // Duplicate key
  if (i === 70) transId = 'TXN-2026-0044'; // Duplicate key

  // 2. Transaction Date (mostly ISO YYYY-MM-DD, a few inconsistent formats)
  const month = String((i % 12) + 1).padStart(2, '0');
  const day = String((i % 27) + 1).padStart(2, '0');
  let transDate = `2026-${month}-${day}`;
  if (i === 15 || i === 45 || i === 85) {
    transDate = `${month}/${day}/2026`; // Inconsistent format to trigger detector
  }

  // 3. Customer ID
  const custId = `CUST-${1000 + (i % 30)}`;

  // 4. Customer Email (PII pattern)
  const custEmail = `client_${i % 30}@enterprise-demo.com`;

  // 5. Payment Card (Luhn card test pattern)
  const card = testLuhnCards[i % testLuhnCards.length];

  // 6. Category, Region, Segment
  const category = categories[i % categories.length];
  const region = regions[i % regions.length];
  const segment = segments[i % segments.length];

  // 7. Quantity (Mostly positive 1-20, insert negative quantities to trigger NEGATIVE_VALUES_IN_COUNT)
  let qty = ((i * 7) % 15) + 1;
  if (i === 22) qty = -3; // Negative count anomaly
  if (i === 64) qty = -1; // Negative count anomaly

  // 8. Unit Price
  const price = ((i * 13.5) % 180 + 15).toFixed(2);

  // 9. Discount (0.0 to 0.3)
  const discount = (i % 5 === 0) ? '' : (0.05 * (i % 6)).toFixed(2);

  // 10. Total Amount (Correlated, with a couple of massive IQR outliers)
  let total = (qty * parseFloat(price) * (1 - (discount ? parseFloat(discount) : 0))).toFixed(2);
  if (i === 18) total = '89500.00'; // High IQR outlier
  if (i === 92) total = '125400.00'; // High IQR outlier

  // 11. Satisfaction rating (Missing in >25% of rows to trigger HIGH_MISSING_RATE)
  const rating = (i % 4 === 0 || i % 7 === 0) ? '' : String((i % 5) + 1);

  // 12. Tax Exempt Status (Constant column: >99% identical)
  const taxStatus = (i === 50) ? 'Exempt' : 'Standard Taxable';

  // 13. Notes (Mixed types: some numbers, some text strings)
  let note = 'Order completed';
  if (i % 10 === 0) note = String(1000 + i); // Numeric string inside text column
  if (i % 15 === 0) note = 'Follow-up required';
  if (i % 25 === 0) note = 'N/A';

  rows.push([
    transId,
    transDate,
    custId,
    custEmail,
    card,
    category,
    region,
    segment,
    qty,
    price,
    discount,
    total,
    rating,
    taxStatus,
    note
  ].join(','));

  // Insert exact duplicate rows at rows 12 and 40
  if (i === 12 || i === 40) {
    rows.push([
      transId,
      transDate,
      custId,
      custEmail,
      card,
      category,
      region,
      segment,
      qty,
      price,
      discount,
      total,
      rating,
      taxStatus,
      note
    ].join(','));
  }
}

const outPath = path.join(__dirname, '..', 'demo', 'retail_intelligence_sample.csv');
fs.writeFileSync(outPath, rows.join('\n'), 'utf8');
console.log(`Generated demo dataset with ${rows.length - 1} rows at: ${outPath}`);
