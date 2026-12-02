# ListNexus

ListNexus is a Next.js application for maintaining a seller's central product inventory, preparing AI-assisted listing drafts, and managing marketplace listings. The current implementation includes Supabase authentication and storage, eBay Production/Sandbox seller setup and Production publishing flows, and development-gated Bonanza prototype routes.

## Technology and architecture

- **Web application:** Next.js App Router, React, and TypeScript.
- **Authentication, database, and images:** Supabase Auth, Postgres, and Storage. Browser code uses the publishable key; privileged server operations use the server-only Supabase secret key.
- **AI listing drafts:** Server routes use configured AI-provider credentials. Draft generation is separate from connecting or publishing to eBay.
- **Marketplaces:** eBay OAuth and Sell APIs support Production and Sandbox account setup; Bonanza routes and SQL are a development-stage integration.
- **Deployment:** Intended for Vercel or another compatible Next.js host. External OAuth redirect URIs and application URLs must match the deployed environment.

The central `products` inventory is the source of truth for ListNexus quantities. Marketplace listing mappings and order-sync records associate external activity with central products. Database SQL scripts in `supabase/` define supporting procedures and tables for selected integrations; they are not automatically run by the app.

## Features

- Account registration and sign-in.
- Central product inventory management and product image uploads.
- AI-assisted listing draft generation, review, and approval.
- eBay seller setup for Production and Sandbox, including account-specific shipping, payment, return policies, and enabled inventory locations.
- eBay Production publish and manual listing-verification workflows.
- Inventory classification and development-gated inventory/order synchronization tools.
- Development-only Bonanza preparation, publishing, and order-sync prototype code.

Bonanza appears in the application code and supporting SQL, but the Settings page currently labels it “Coming Soon.” Do not treat the Bonanza workflow as production-ready.

## Local setup

1. Install a supported Node.js release and npm.
2. Install dependencies from the repository root:

   ```powershell
   npm install
   ```

3. Configure a local `.env.local` file with the Supabase project URL and publishable key, plus the server-only Supabase secret key. Add AI and marketplace credentials only for integrations you intend to test. Never commit `.env.local` or expose secret keys in client-side variables.
4. Configure Supabase Auth redirect/confirmation settings and the `product-images` storage bucket and policies required by the application.
5. Review the SQL scripts in `supabase/` against the deployed schema and back up the database before applying any script. Some features require corresponding SQL functions/tables; this project does not run migrations automatically.
6. Configure eBay Production and Sandbox OAuth applications, redirect URIs, seller accounts, policies, and enabled inventory locations as appropriate. Production and Sandbox credentials/configuration must remain separate.
7. Start the development server:

   ```powershell
   npm run dev
   ```

8. Open the local URL shown by Next.js. Production build and start commands are `npm run build` and `npm run start`.

The source references environment variables in individual server/client modules. Review those references when preparing a deployment; this README intentionally does not include credentials or values from local environment files.

## Database and marketplace notes

- User-facing database queries should be scoped by authenticated user and protected by Supabase Row Level Security. Routes using the service-role client must perform their own authentication and ownership checks.
- `supabase/ebay_paid_orders.sql`, `supabase/inventory_sync_outbox.sql`, `supabase/ebay_production_oauth_transactions.sql`, and the Bonanza SQL files provide supporting database objects for their respective prototypes. Verify schema compatibility and function permissions before applying them.
- The eBay Production publish route can create or publish a real marketplace listing. It is not a safe test endpoint. A successful build does not validate live account configuration or external API behavior.
- Order synchronization is not necessarily real-time oversell prevention. Preview/read-only paths should be used before any explicitly approved inventory-changing operation.
- Bonanza publication and order-sync support remain prototype/development gated. The SQL file `supabase/bonanza_sync.sql` defines `marketplace_listings`, while application routes currently use `bonanza_publications`; confirm the deployed schema before enabling those routes.

## Demonstration walkthrough

Use a dedicated test account, test product, and eBay Sandbox account for demonstrations wherever possible.

1. Register and sign in; confirm the new account can open the dashboard.
2. Create a product with a unique SKU, positive quantity, and required product details.
3. Upload at least one image and confirm it appears with the product.
4. Generate an AI listing draft without connecting eBay. Review and edit its content, then approve it.
5. Connect an eBay account only when authorized. Select the matching environment, refresh that account's policies and enabled inventory locations, choose defaults, and save them.
6. Review the draft and publishing configuration. For a non-live walkthrough, use Sandbox only if the relevant Sandbox publish path is configured and tested; do not call the Production publish route as a demo shortcut.
7. After an authorized marketplace listing operation, use the read-only listing verification UI and show its reported status. Verification requires valid account access and marketplace data.
8. Demonstrate inventory/order synchronization in preview mode first. Do not apply order imports or outbound quantity changes without explicit approval.

## Validation status

Latest local checks:

- `npx tsc --noEmit` — passed.
- `npm run build` — passed.
- `git diff --check` — passed.
- Focused ESLint on eBay Production publishing, Seller Setup, and mapping routes — passed, including `src/app/api/ebay/production/publish/route.ts`.
- `npx eslint src` — failed with existing lint errors and warnings across application files.
- `npm run lint` — failed; the configured command also traverses the nested `csci-3342-web-development-fall-2026-final-project-group-28` project, which reports lint errors.
- Automated tests — not configured: no root `test` script or discovered root test files.

These are local code checks only. Browser workflows, Supabase RLS and SQL execution, AI-provider calls, real-account OAuth, marketplace publishing, listing verification, and synchronization have not been verified end-to-end. The live schema was confirmed through the Supabase SQL Editor to use `marketplace_listings.environment` (`text`); source mapping queries use that spelling.

## Known limitations and approval gates

- Confirm required Supabase schema, RLS policies, storage policies, and SQL procedures in the intended deployment before demonstration.
- Confirm eBay Production and Sandbox credentials and account-specific setup with the project owner. No credentials were changed in this audit.
- Do not publish, revise, or end Production listings; apply order-sync changes; push marketplace quantities; apply database scripts; or deploy without explicit approval.
- Reconcile the Bonanza table naming/schema discrepancy before enabling Bonanza routes.
- Add a project-scoped lint command/configuration and focused workflow tests when the repository's test strategy is established.
- Verify the full registration-to-listing workflow in a browser and marketplace Sandbox. Production verification must be an explicitly approved, controlled operation.

## Submission checklist

- [ ] Confirm assignment rubric and required submission artifacts with the course materials.
- [ ] Provision and test a clean account, product, image upload, and AI draft.
- [ ] Validate seller policies and location selection against the intended eBay account and environment.
- [ ] Demonstrate publishing only in the approved test environment; separately obtain approval before any Production listing action.
- [ ] Confirm read-only listing verification and document what it actually returns.
- [ ] Review Supabase RLS, storage access, and required SQL objects in the intended deployment.
- [ ] Run and record project-scoped typecheck, build, lint, and tests immediately before submission.
- [ ] Review the live demo for secrets, test-only controls, and known limitations.

## Browser-testing checklist

- [ ] Register a dedicated test account; confirm email verification and sign-in behavior.
- [ ] Create a test product, upload supported images, and confirm the product and images appear in inventory.
- [ ] Generate an AI draft without eBay connected; review, edit, approve, and confirm it remains tied to the correct product.
- [ ] Connect an eBay Sandbox account; load account policies and enabled locations, save defaults, switch environments, and confirm Production/Sandbox selections remain separate.
- [ ] Exercise missing-policy, missing-location, expired-session, unavailable-AI, and failed-upload messages without invoking Production publishing.
- [ ] Publish only to Sandbox if the Sandbox path is explicitly configured and authorized; verify the listing there and confirm local inventory/mapping status.
- [ ] Check unauthorized navigation/API requests and confirm another user's products and drafts are inaccessible.

## Vercel deployment checklist

- [ ] Confirm the target Supabase project, deployed schema, RLS policies, Storage bucket policies, and required SQL objects with the project owner.
- [ ] Configure production environment variables in Vercel without exposing values; use the correct Supabase project keys and server-only secret key.
- [ ] Configure the production app URL, Supabase Auth redirect/confirmation URLs, and eBay OAuth redirect URIs to match the deployed domain.
- [ ] Confirm the AI provider/model and eBay OAuth applications are configured for the intended environment; keep Sandbox and Production credentials separate.
- [ ] Review build output, deployment logs, and Vercel environment-variable scopes; do not put secret keys in `NEXT_PUBLIC_*` variables.
- [ ] Deploy only after explicit owner approval, then run the browser checklist against the deployment without publishing a Production listing unless separately authorized.
