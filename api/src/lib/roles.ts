export const ROLE_IDS = ['ADMIN', 'ADMIN_USER', 'BRANCH_MANAGER', 'STORE_USER', 'WAREHOUSE_PICKER', 'AUDITOR', 'DIRECTOR', 'PURCHASER'] as const;

export type Role = typeof ROLE_IDS[number];
