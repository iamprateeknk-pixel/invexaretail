# Enterprise 2.0 screen manifest

This records the implemented entry points, owning code, available evidence and outstanding acceptance work for blueprint §18. Product and operator sign-off is pending. The [component catalog](component-catalog.md) records the shared patterns, and the [release scorecard](../release-evidence/release-scorecard.md) defines G01–G10 and their hosted acceptance criteria.

## Retail workspace

The [navigation catalog][navigation] defines which roles and entitlements can see a section. The [permission gate][permissions] applies the same check to direct links. The listed API entry points own the action permissions, inputs and state transitions. A visible page alone does not confer any write permission. The [role journeys](role-journeys.md) describe the nine available role homes and their outstanding acceptance work.

| Route | Web implementation | API owner | Available evidence | Handoff still owed |
| --- | --- | --- | --- | --- |
| `#/dashboard` | [Dashboard][dashboard] | [Operational insights][core-insights] | [Axe][axe] and [role landing][roles] | Hosted operator acceptance |
| `#/director` | [Company overview](../../web/src/components/workspace/pages/DirectorPage.jsx) | [Director reports][reports-api] | [Browser journey](../../web/e2e/director-workspace.spec.js) and [PostgreSQL scope](../../api/src/routes/director-report.postgres.test.ts) | Verify staged data, valuation policy and real-device handoff |
| `#/warehouse-workspace` | [Warehouse operations](../../web/src/components/workspace/pages/WarehouseWorkspacePage.jsx) | [Warehouse API](../../api/src/routes/warehouse-workspace.ts) | [Browser verification](../../web/e2e/warehouse-workspace.spec.js) and [PostgreSQL transition](../../api/src/routes/warehouse-workspace.postgres.test.ts) | Hosted receiving, QC, correction handoff and physical-scanner evidence |
| `#/inventory` | [Items and stock][inventory] | [Catalogue][core-catalog] | [Phone stock view][roles] and [keyboard table][toolbar] | Dense tablet, zero-balance and stale-data review with operators |
| `#/item-search` | [Item search and stock detail][item-search] | [Item search and adjustment][items] | [Search, adjustment and lost-response recovery][item-search-e2e] · G05 | Screen reader and real scanner verification |
| `#/inventory-health` | [Inventory health][inventory-health] | [Reports API][reports-api] | Shared navigation and route permission gate | Scoped risk filters, partial data and drill-down review |
| `#/stock-update` | [Stock update][stock-update] | [Stock and import commands][core-imports] | [Route validation][validation] | Offline recovery, conflict and action-rights review |
| `#/import-wizard` | [ERP file import][import-wizard] | [Staged imports][imports] | [Import and reversal journey][g10] · G10 | Hosted run with operator review of rejected rows |
| `#/expiry` | [Lots and expiry][expiry] | [Operational insights][core-insights] and [operations][operations] | [PostgreSQL expiry alerts][expiry-api] | [Scoped queue, retry and write-off journey][expiry-browser] |
| `#/catalog` | [Tags and custom fields][catalog] | [Catalogue][core-catalog] | [Tenant-scoped item repository][item-repo] | Keyboard field editor, validation and tenant policy acceptance |
| `#/counts` | [Stock counts][counts] | [Counts][core-counts] | [Mobile blind count and retry][roles] · [Hosted stocktake scenario][g03] | Signed-device restart, recount and independent approval acceptance |
| `#/campaigns` | [Auto stock take][campaigns] | [Stocktake campaign routes][campaign-api] | [Assignment planning][campaign-tests] | Full campaign lifecycle with supervised closure and staffing |
| `#/transfers` | [Transfers][transfers] | [Transfer router][transfers-api] | [Phone receiving][roles] · [Transfer reconciliation][g02] | Hosted dispatch and partial/damaged receiving, scanner and print checks |
| `#/picking` | [Picking and receiving][picking] | [Pick tasks][core-picking] | [Assigned picker and phone task flow][roles] · [Packing corrections](../../web/e2e/warehouse-workspace.spec.js) · G02 | Staged correction handoff and hardware acceptance |
| `#/putaway` | [Bins and putaway][putaway] | [Warehouse][warehouse-api] | [Putaway scope][putaway-api] · [Purchase receipt][g01] | Scanner feedback, unavailable bins and resume on a signed device |
| `#/purchase-orders` | [Purchase orders][purchase-orders] | [Procurement][procurement] | [Purchase API][purchase-api], [Purchaser journey](../../web/e2e/purchaser-workspace.spec.js), [delivery calendar](../../web/e2e/purchase-deliveries.spec.js) and [receipt journey][g01] · G01 | Staged branch-request decisions, hosted receipt and physical-device handoff evidence |
| `#/orders` | [Channel orders][orders] | [Operations][operations] | [Marketplace replay to refund][g04] · G04 | Hosted delivery, return and refund with operator acceptance |
| `#/qc` | [Quality control][qc] | [QC and exceptions][qc-api] | [Tenant-scoped inspection references][qc-test] · G01 | Keyboard review of failed lots and quarantine disposition |
| `#/assets` | [Equipment check-in and out][assets] | [Operations][operations] | [Register retry and cancelled return][roles] | Deployed check-in journey and offline state |
| `#/jobs` | [Jobs and projects][jobs] | [Jobs][jobs-api] | [Failed request and empty search on a phone][roles] | Job mutation, scoped actions and stale-data acceptance |
| `#/command-center` | [Command center][command-center] | [Command center API][command-api] | [Slow metrics, retry and role queue][roles] · [Light/dark phone axe][axe] | Real workload and staff usability, including incomplete queue data |
| `#/approvals` | [Count and approval workspace][counts] | [Counts][core-counts] and [workflow approvals][workflow-api] | [Canonical posting and independent review][count-posting] · G03 | Approval-role and conflict journeys for all command types |
| `#/reports` | [Reports][reports] | [Reports API][reports-api] | [Browser recovery and axe][roles] · [Tenant-scoped report policy][reports-studio] | Keyboard and screen-reader review of configured reports and exports |
| `#/intelligence` | [Intelligence][intelligence] | [Intelligence API][intelligence-api] | Shared navigation and route permission gate | Forecast holdout proof, stale results and partial-data states |
| `#/exceptions` | [Exception inbox][exceptions] | [QC and exceptions][qc-api] | [Axe][axe] and [PostgreSQL exception scoping][exception-test] | Staff journey for ownership, escalation and resolved history |
| `#/alerts` | [Alerts and activity][alerts] | [Operations][operations] | [PostgreSQL notification scope][operation-scope] | Real alert delivery and offline recovery |
| `#/integrations` | [Retail integrations][integrations] | [Operations][operations] | [Webhook PostgreSQL suite][webhook-test] | Keyboard configuration, delivery failure and operator recovery |
| `#/connectors` | [Marketplace connectors][connectors] | [Operations][operations] | [Connector PostgreSQL suite][connector-test] · G04 | Hosted marketplace setup and error recovery |
| `#/saas` | [SaaS and tenants][saas] | [Retail platform bridge][saas-api] | Shared route permission gate | Tenant provisioning and lifecycle acceptance |
| `#/admin` | [Administration][admin] | [Identity][core-identity] | Shared route permission gate | Action permission matrix and access-change recovery |
| `#/entity` | [Linked record detail][entity] | [Entity detail][entity-api] | [Tenant scope and role evidence][entity-test] and [route catalog][route-catalog] | Browser journey for missing entities and detail keyboard navigation |

## Sign-in, Studio and device journeys

| Entry point | Implementation and API | Available evidence | Handoff still owed |
| --- | --- | --- | --- |
| Retail sign-in and session recovery | [Login form][login] and [enterprise auth][auth-api] | [Sign-in retry and navigation recovery][roles] · [Axe][axe] · G07 | Real passkey, assistive technology, and hosted failure matrix |
| Standalone Control Plane | [Admin panel shell][standalone] and [Control Plane API][control-api] | [Phone, theme, and failed-handoff recovery][admin-e2e] · [PR #239](https://github.com/iamprateeknk-pixel/invexaretail/pull/239) | Hosted SSO and device-linked sign-in |
| Control Plane company selection and session | [Control Plane app][control] and [Control Plane API][control-api] | [Company switching and mobile settings][company-e2e] · [PR #241](https://github.com/iamprateeknk-pixel/invexaretail/pull/241) | Staged platform and company operator journeys |
| Studio columns, fields, rules, workflows, automations, reports and mobile policies | [Studio section][studio] and [Control Plane and Studio API][control-api] | [Studio preview and editors][studio-e2e] · [Published runtime integration][runtime-api] · G06 | All six deployed configuration capabilities, recovery from editing conflicts and hardware proof |
| Studio review, publish, compare and rollback | [Studio section][studio] and [Control Plane and Studio API][control-api] | [Phone preview and restore][studio-e2e] · [Hosted Studio release scenario][g06] | Separate reviewer, tenant and client acceptance against hosted staging |
| Control Plane health, billing and integration management | [Health][cp-health], [Billing][cp-billing], [Integrations][cp-integrations] and [Control Plane API][control-api] | [Health recovery][health-e2e] and [company settings accessibility and retry][company-e2e] | Staged credentials and a real payment-provider rehearsal |
| Cross-cutting navigation, filters, notifications and recovery | [Workspace chrome][chrome] and [shared UI catalog](component-catalog.md) | [Keyboard navigation, narrow viewport and failed page bundle][roles] · [Table controls][toolbar] | Manual 200% zoom and screen-reader verification by task |
| Native login, count, scan, receive and offline recovery | [Flutter app][native] and [offline contract](../offline-contract-and-mobile-store.md) | [Android, iOS and Windows acceptance matrix][devices] · G08 | Signed iOS and Windows artifacts and operator hardware trials |

The per-screen sign-off still needs approved designs, action-rights and validation checks, state coverage, and measured keyboard and task timings. A local or API test is recorded as evidence for the behavior it exercises. See the [blueprint audit](../release-evidence/enterprise-2.0-blueprint-audit.md) for release dependencies.

[navigation]: ../../web/src/lib/workspace.js
[permissions]: ../../web/src/lib/permissions.js
[route-catalog]: ../../web/src/hooks/useSectionRoute.js
[dashboard]: ../../web/src/components/workspace/pages/DashboardPage.jsx
[inventory]: ../../web/src/components/workspace/pages/InventoryPage.jsx
[item-search]: ../../web/src/components/workspace/pages/ItemStockDetailPage.jsx
[inventory-health]: ../../web/src/components/workspace/pages/InventoryHealthPage.jsx
[stock-update]: ../../web/src/components/workspace/pages/StockUpdatePage.jsx
[import-wizard]: ../../web/src/components/workspace/pages/ImportWizardPage.jsx
[expiry]: ../../web/src/components/workspace/pages/ExpiryPage.jsx
[expiry-browser]: ../../web/e2e/expiry-workspace.spec.js
[catalog]: ../../web/src/components/workspace/pages/CatalogPage.jsx
[counts]: ../../web/src/components/workspace/pages/CountsPage.jsx
[campaigns]: ../../web/src/components/workspace/pages/CampaignsPage.jsx
[transfers]: ../../web/src/components/workspace/pages/TransfersPage.jsx
[picking]: ../../web/src/components/workspace/pages/PickingPage.jsx
[putaway]: ../../web/src/components/workspace/pages/PutawayPage.jsx
[purchase-orders]: ../../web/src/components/workspace/pages/PurchaseOrdersPage.jsx
[orders]: ../../web/src/components/workspace/pages/OrdersPage.jsx
[qc]: ../../web/src/components/workspace/pages/QcPage.jsx
[assets]: ../../web/src/components/workspace/pages/AssetsPage.jsx
[jobs]: ../../web/src/components/workspace/pages/JobsPage.jsx
[command-center]: ../../web/src/components/workspace/pages/CommandCenterPage.jsx
[reports]: ../../web/src/components/workspace/pages/ReportsPage.jsx
[intelligence]: ../../web/src/components/workspace/pages/IntelligencePage.jsx
[exceptions]: ../../web/src/components/workspace/pages/ExceptionsPage.jsx
[alerts]: ../../web/src/components/workspace/pages/AlertsPage.jsx
[integrations]: ../../web/src/components/workspace/pages/IntegrationsPage.jsx
[connectors]: ../../web/src/components/workspace/pages/ConnectorsPage.jsx
[saas]: ../../web/src/components/workspace/pages/SaasPage.jsx
[admin]: ../../web/src/components/workspace/pages/AdminPage.jsx
[entity]: ../../web/src/components/workspace/pages/Entity360Page.jsx
[chrome]: ../../web/src/components/workspace/WorkspaceChrome.jsx
[login]: ../../web/src/components/auth/LoginCard.jsx
[standalone]: ../../admin-panel/src/login-html.js
[control]: ../../web/src/control-plane/ControlPlaneApp.jsx
[studio]: ../../web/src/control-plane/sections/StudioSection.jsx
[cp-health]: ../../web/src/control-plane/sections/HealthSection.jsx
[cp-billing]: ../../web/src/control-plane/sections/BillingSection.jsx
[cp-integrations]: ../../web/src/control-plane/sections/IntegrationsSection.jsx
[native]: ../../mobile/lib/main.dart
[devices]: ../../mobile/SETUP.md#signed-staging-device-acceptance
[core-insights]: ../../api/src/routes/core-insights.ts
[core-catalog]: ../../api/src/routes/core-catalog.ts
[core-imports]: ../../api/src/routes/core-imports.ts
[core-counts]: ../../api/src/routes/core-counts.ts
[core-picking]: ../../api/src/routes/core-picking.ts
[core-identity]: ../../api/src/routes/core-identity.ts
[items]: ../../api/src/routes/items.ts
[imports]: ../../api/src/routes/imports.ts
[transfers-api]: ../../api/src/routes/transfers.ts
[warehouse-api]: ../../api/src/routes/opext-bins.ts
[campaign-api]: ../../api/src/routes/campaigns.ts
[operations]: ../../api/src/routes/operations-extension.ts
[procurement]: ../../api/src/routes/catalog-procurement.ts
[qc-api]: ../../api/src/routes/opext-qc-exceptions.ts
[jobs-api]: ../../api/src/routes/opext-jobs.ts
[command-api]: ../../api/src/routes/command-center.ts
[workflow-api]: ../../api/src/routes/opext-rules.ts
[reports-api]: ../../api/src/routes/reports.ts
[intelligence-api]: ../../api/src/routes/opext-intelligence.ts
[saas-api]: ../../api/src/routes/opext-platform.ts
[entity-api]: ../../api/src/routes/entities.ts
[entity-test]: ../../api/src/routes/entities.postgres.test.ts
[auth-api]: ../../api/src/routes/enterprise-auth.ts
[control-api]: ../../api/src/routes/control-plane.ts
[validation]: ../../api/src/routes/validation-envelope.http.test.ts
[expiry-api]: ../../api/src/routes/operations-extension-expiry-alerts.postgres.test.ts
[item-repo]: ../../api/src/lib/repositories/item-repository.postgres.test.ts
[campaign-tests]: ../../api/src/lib/stock-take-campaign.test.ts
[putaway-api]: ../../api/src/routes/operations-extension-putaway-tasks.postgres.test.ts
[purchase-api]: ../../api/src/routes/catalog-procurement-purchase-orders.postgres.test.ts
[qc-test]: ../../api/src/routes/operations-extension-qc-inspection-refs.postgres.test.ts
[count-posting]: ../../api/src/lib/persistence-canonical-posting.postgres.test.ts
[reports-studio]: ../../api/src/routes/reports-studio.postgres.test.ts
[exception-test]: ../../api/src/routes/operations-extension-exception-refs.postgres.test.ts
[operation-scope]: ../../api/src/routes/operations-extension-p0-company-scope.postgres.test.ts
[webhook-test]: ../../api/src/routes/operations-extension-webhooks.postgres.test.ts
[connector-test]: ../../api/src/routes/operations-extension-connectors.postgres.test.ts
[runtime-api]: ../../api/src/routes/runtime-config.http.test.ts
[axe]: ../../web/e2e/accessibility.spec.js
[roles]: ../../web/e2e/role-journeys.spec.js
[toolbar]: ../../web/e2e/table-toolbar.spec.js
[item-search-e2e]: ../../web/e2e/item-stock-detail.spec.js
[admin-e2e]: ../../web/e2e/admin-panel.spec.js
[company-e2e]: ../../web/e2e/control-company-settings.spec.js
[health-e2e]: ../../web/e2e/control-health.spec.js
[studio-e2e]: ../../web/e2e/studio-preview.spec.js
[g01]: ../../web/e2e/staging/07-purchase-receipt.spec.js
[g02]: ../../web/e2e/staging/03-transfer.spec.js
[g03]: ../../web/e2e/staging/04-count.spec.js
[g04]: ../../web/e2e/staging/05-order-fulfil.spec.js
[g06]: ../../web/e2e/staging/09-studio-release.spec.js
[g10]: ../../web/e2e/staging/06-late-import.spec.js
