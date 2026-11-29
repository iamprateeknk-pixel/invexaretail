# Control Plane Studio - admin guide

For the person who sets up a company at `control.invexaretail.com`. No coding needed. Everything below is
per company: lock one company first (Company list -> **Lock session**), then open **Studio**.

Changes to table layouts and formulas go to a **draft**. Nothing changes for your team until you open
**Publish** and publish. Import columns are different: they apply as soon as you press **Save columns**.

## 1. Excel import columns (Studio -> Import columns)

Pick the import: **Stock / opening stock**, **Daily sales** or **Daily purchase**.

| You want to | Do this |
|---|---|
| Change the column order of the Excel file | Use the up / down arrows. The grey box on top shows the order your file will have. |
| Use your own header names | Type the new name in the box. Old standard names still work. |
| Accept other names a supplier file uses | Fill "Other header names" (comma separated). |
| Make a column compulsory | Tick **Required**. A file without it is rejected with the column name; a blank cell rejects only that row. |
| Fill an empty cell automatically | Type a **Default when empty**. |
| Ignore a column | Untick **Use**. |
| Work a number out instead of reading it (stock import) | Open **Calculate from other columns** under a number column, click the columns and `+ - * /` to build e.g. Cartons × Pack Qty. The value is calculated for every row; the column need not be in the file. A row with an empty input is rejected on its own. |
| Add your own column (stock import only) | **Add column**, choose Text / Number / Date. Values are saved on each item (matched by item code) when the import is confirmed. |

Always on (greyed out): item name for stock; bill no., bill date, item name, quantity (and branch for sales).
**Download template** on the import screens gives a file in exactly your layout. **Back to standard** restores the default.

Rate, Amount, Sales Return Qty and Purchase/Sale value start switched off; tick **Use** if your file has them.

## 2. Table columns (Studio -> Stock columns)

Choose the table: **Items & stock**, **Lots & expiry** or **Item detail: lots**.

- Arrows move a column, the name box renames it, **Shown / Hidden** hides it.
- **Who sees it** (under each column) limits it to chosen roles. Admin always sees every column.
- Item name / lot number and the Open / Print button cannot be hidden or restricted.
- **Show an item field as a column** adds a custom item field (Shelf Rack, MRP...) as a column.
- Press **Save to draft**, then publish.

## 3. Formulas (Studio -> Formulas)

Make a column that is calculated for every row, or change how **Available** is worked out.
Nothing here changes real stock numbers.

1. Choose the table, press **New calculated column** (or a ready-made recipe).
2. Name it, click fields and operators to build the formula, or type it.
3. The box under the formula shows the result for sample numbers, or says in plain words what is wrong.
4. **Save to draft**, then publish.

Fields: **Items & stock** - physical, book, variance, quarantine, reserved, value.
**Lots** - quantity, days_to_expiry, purchase_value, sale_value.
**Item detail lots** - days_to_expiry, purchase_value, sale_value.

Operators `+ - * / %`, brackets, comparisons `< > <= >= = !=`, and `MAX(a,b)`, `MIN(a,b)`, `ROUND(x,2)`,
`ABS(x)`, `FLOOR(x)`, `CEIL(x)`, `IF(test, then, else)`.

Examples: `max(0, physical - reserved - quarantine)`, `if(book = 0, 0, round(variance / book * 100, 1))`,
`round(days_to_expiry / 7, 1)`, `sale_value - purchase_value`.

A cell shows "-" when the formula cannot be worked out for that row (divide by zero, or a lot with no expiry date).
A formula that reads book / variance / reserved / quarantine / value is hidden from people who cannot see system stock.

## 4. Simple and Advanced (every screen)

The **Simple / Advanced** switch at the top of the Control Plane applies to every screen and is remembered on
your computer. **Simple** shows only plain choices (names, drop-downs, ticks) and a one-line summary of what
each entry does. **Advanced** also shows the technical bits: keys, raw column/scope lists, the rule's stored
condition, workflow version, the sample sync test and "Go back to version 1".

Every Studio list (Extra fields, Rules, Reports, Automations, Mobile app, and Approvals in the left menu) works
the same way as Import columns: edit in place, **Add**, the bin icon to remove, then **Save changes** (or
**Discard**). Saved changes go to the draft; **Publish** makes them live.

| Screen | What you set | Used by the app today? |
|---|---|---|
| Extra fields | Field name, record type, value type and whether it must be filled | Published item fields appear in Item Stock Detail. Fields the creator can see and edit also appear in Add item, where required fields must have a value. |
| Rules | When *this* is more/less than *that* (several conditions = all must be true), then *do this*. **Try your rules** checks a made-up case. | Not yet - only the Try box runs them |
| Reports | Dataset, columns, calculated columns, exact filters, grouping and schedules | Run a published report on demand in the Reports workspace. Company administrators can also open and export the latest scheduled result. |
| Automations | When something happens / on a schedule, then do something | Published, enabled rules can send an in-app notification to company admins. They can also create an Exception Inbox task when task delivery is enabled. |
| Mobile app | Per role: screens, what is kept offline, how long it may stay offline | Not yet - the phone app shows its standard screens |
| Approvals | For supported operations, send amounts above a threshold to a branch manager or administrator. **Try an amount** previews the policy. | Published workflows apply at the approval gate. A stricter company approval rule can still require review. |

Pending approvals keep the workflow version under which they were created.
Reviewers can still decide those requests after publication or rollback.
When an operation is submitted again, the server evaluates the current
policy. If the current version requires approval, the operation needs a
decision for that version. Repeating the same command within that version
reuses its request. Previous decisions remain in approval history.

Each of these screens shows a yellow note while the app does not act on it yet, so nobody expects an effect.

For purchase receiving, pick **A purchase receipt is recorded**, choose a notification or task, enable it, then save and publish. Each successful partial or final receipt can trigger the rule once. Retrying a receipt and rejecting a receipt do not trigger another run. Studio shows the configuration version used for each run.

When an admin adds an item, the form loads the current published item fields. If another version goes live while the form is open, reload the item fields before saving. The code and name stay in the form. Recheck the company fields after reloading.

Use exact match filters to limit a report. Text filters use the spelling and case shown in the report. Choose **Group results by** to show the number of matching records in each group. The workspace displays and exports up to 500 matching rows or groups. With PostgreSQL connected, the API filters and groups stock, count, transfer, sales and purchase order records at the selected location before limiting results.

Stock availability uses on-hand stock less reservations. Quarantined stock stays in its own column. Transfer reports only show location names that the viewer can access.

Add **Lot** and **Value** to see stock value by lot. Value is on-hand quantity multiplied by the first positive cost available, using landed unit cost before purchase rate. Values are rounded to two decimal places. A lot without a valid recorded unit cost has a blank value. An empty lot with a recorded cost shows zero. The database-free demo leaves value blank.

Use **Add calculated column** to give a result its own name and enter a formula such as `ROUND(value / physical, 2)` for unit cost. Formulas use the dataset's numeric fields and run for each displayed record. An unavailable input or division by zero leaves that cell blank. Filters and grouping use the dataset's fields. Calculated columns appear in detail tables and their CSV exports.

To schedule a report, choose a cadence and one company location, save, then publish. The worker uses the company timezone and can catch up later on the scheduled day. It sends a notification to active company administrators when the snapshot is ready. In **Reports**, select the report and scheduled location, then choose **Latest scheduled run** to view or export the result. Studio shows recent run status and failures. Republishing cancels pending runs from the prior version and switches the workspace to results from the new version. Older run records stay in the database.

Studio validates report settings on save and on publish. If a draft includes an older report with an unsupported column or filter, correct that report before publishing the draft.

## 5. Going live and undoing

**Publish** tab: **See what this role gets**, then **Publish**. **Go back to version 1** (Advanced) returns to the first version.
Layouts are versioned together, so rollback restores columns and formulas of all three tables.

## For developers

- Engine: `api/src/lib/formula.ts`; `web/src/lib/formula.js` is generated from it
  (`node api/scripts/sync-formula-to-web.mjs`, checked by a test).
- Import profiles: `api/src/lib/import-profile.ts`; custom column values: `api/src/lib/import-custom-values.ts`.
- Table layouts live in the config version page (`page.columns`, `page.tables.{lots,itemLots}`),
  edited through `ControlPlane.setStockColumnLayout / setStockFormulaColumn / addItemFieldColumn`.
- Web: `web/src/control-plane/*` (editors), `web/src/lib/{stock,lots,item-lot}-table.js` (rendering).
- Simple / Advanced: `web/src/control-plane/studio-mode.jsx` (`StudioModeProvider`, `Advanced`, the shared
  `StudioListEditor`); plain-language catalogues and converters (rule rows <-> condition object, approval model
  <-> workflow graph): `studio-catalog.js`. New Studio lists should reuse `StudioListEditor` rather than a new form.
- Removing a draft entry: `DELETE /studio/v1/{fields|rules|reports|automations|workflows|mobile-policy}/:key`
  (`ControlPlane.removeDraftEntry`; a field's key is `entityType:fieldKey`). `POST /studio/v1/fields` with
  `replace: true` edits a field in place.
