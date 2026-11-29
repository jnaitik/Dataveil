const fs = require('fs');
const path = require('path');
const Papa = require('papaparse');

// We can test Papa parsing and calculate metrics to verify what the UI displays
const csvPath = path.join(__dirname, '..', 'demo', 'retail_intelligence_sample.csv');
const content = fs.readFileSync(csvPath, 'utf8');

Papa.parse(content, {
  header: true,
  dynamicTyping: false,
  skipEmptyLines: true,
  complete: (results) => {
    console.log(`Parsed rows: ${results.data.length}`);
    console.log(`Columns (${results.meta.fields.length}): ${results.meta.fields.join(', ')}`);
    
    // Check duplicates
    const seen = new Set();
    let dupes = 0;
    results.data.forEach(row => {
      const serialized = JSON.stringify(row);
      if (seen.has(serialized)) dupes++;
      else seen.add(serialized);
    });
    console.log(`Exact duplicate rows: ${dupes}`);
    
    // Check negatives
    const negatives = results.data.filter(r => Number(r.quantity) < 0);
    console.log(`Negative quantity rows: ${negatives.length}`);
    
    // Check outliers
    const outliers = results.data.filter(r => Number(r.total_amount) > 50000);
    console.log(`Total amount extreme outliers (>50k): ${outliers.length}`);
  }
});
