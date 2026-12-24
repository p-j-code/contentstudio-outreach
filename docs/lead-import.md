# Importing leads from CSV

Import only contacts you are allowed to use.

```csv
business_name,phone,ig_handle,website,email,area,city,owner_name,notes
"Sample Bakery",+910000010223,@sample_bakery,https://www.sample-bakery.example,info@sample-bakery.example,Kothrud,Pune,Asha Rao,"Met at a trade fair"
"Windmill Bakers",+910000014811,,,,Aundh,Pune,,
```

- The phone numbers above are made up: no Indian number starts with 0 after `+91`. Replace them with real ones.
- The first line must be the header. Column order does not matter, and only `business_name` is required.
- One import takes at most 500 rows and 1 MB.
- A row that matches an existing lead is reported as a duplicate and skipped.
- In free text such as names and notes, a cell that starts with `=`, `+`, `-` or `@` is stored with a `'` in front, so it cannot run as a spreadsheet formula. Phone numbers and Instagram handles are cleaned up as usual.

There are three ways to import:

- **Web console:** open **Review queue** and use the CSV import there.
- **Telegram:** send the file with the caption `/lead import`.
- **Command line:** `npm run build && node dist/scripts/import-leads.js leads.csv`
