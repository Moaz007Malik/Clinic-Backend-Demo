# Clinic Backend Demo (Linden)

**Express + PostgreSQL API for Linden — multi-tenant clinic operations, clinical charts, pharmacy, and finance.**

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-18+-00ffc6?style=for-the-badge&logo=nodedotjs&logoColor=00ffc6&labelColor=0d1117" alt="Node.js 18+" />
  <img src="https://img.shields.io/badge/Express-4-00ffc6?style=for-the-badge&logo=express&logoColor=00ffc6&labelColor=0d1117" alt="Express 4" />
  <img src="https://img.shields.io/badge/PostgreSQL-Database-00ffc6?style=for-the-badge&logo=postgresql&logoColor=00ffc6&labelColor=0d1117" alt="PostgreSQL" />
  <img src="https://img.shields.io/badge/Zod-Validation-00ffc6?style=for-the-badge&logo=zod&logoColor=00ffc6&labelColor=0d1117" alt="Zod" />
</p>

## Overview

This repository is the **API only** for the Linden clinic demo (package name `linden-api`, health payload `service: "linden"`). It is an Express server that uses PostgreSQL (schema `atrium`) with the `pg` client. Auth is a hashed session token (not JWT), with optional TOTP MFA via `otpauth`. Requests are scoped by organization and clinic. The UI lives in [Clinic-Full-Demo](https://github.com/Moaz007Malik/Clinic-Full-Demo).

Listen port defaults to `4000`. CORS allows local Vite (`5173`), a named Vercel frontend host, and extra origins from `CORS_ORIGIN`.

## Features

**Auth and tenancy**

- Login, logout, onboarding, `GET /api/auth/me`, and public tenant lookup by slug
- TOTP MFA setup, enable, and disable
- Organizations, clinics, departments, rooms, wards, roles, and permissions
- Subscription plans and tenant/platform administration

**Patients and scheduling**

- Patient records, charts, timelines, and duplicate checks
- Appointments, queue, and waiting list

**Clinical**

- Encounters (prepare, sign, complete, amend), vitals, follow-ups, treatment plans, referrals
- Prescriptions, laboratory orders and results, imaging orders
- Telemed room messages
- Chart briefs and stock forecasts computed from clinic data (heuristics, not an LLM)

**Operations and finance**

- Medicines, stock receive/adjust/transfer, purchase orders, suppliers, pharmacy dispense
- Invoices, payments, insurers, policies, and claims
- Employees, attendance, and leave
- Payroll, vendor bills, and accounting journals

**Platform**

- Dashboards, notifications, audit log, facilities, services and prices, tax codes
- Staff schedules, backups, integrations/webhooks, and a `/api/health` check

`npm run db:setup` runs `src/seed.js` against the database (set `RESET_DEMO=1` to re-seed).

## Tech stack

| Area | Technology |
|------|------------|
| Runtime | Node.js, Express |
| Data | PostgreSQL (`pg`), `schema.sql` |
| Auth | Session tokens, bcryptjs, otpauth (TOTP) |
| Security | Helmet, CORS, express-rate-limit |
| Validation | Zod |

## Project structure

```
├── schema.sql                 # Tables (organizations, clinics, clinical, finance, …)
├── .env.example
├── package.json
└── src/
    ├── index.js               # Express bootstrap and route mounts
    ├── db.js                  # Postgres pools
    ├── auth.js                # Session auth + TOTP helpers
    ├── seed.js                # Demo data loader
    └── routes/
        ├── auth.js
        ├── patients.js
        ├── appointments.js
        ├── clinical.js
        ├── operations.js
        ├── finance.js
        └── platform.js
```

## Getting started

Requires **Node.js 18+** and a PostgreSQL database (local or a hosted pooler).

```bash
cp .env.example .env
# Set DATABASE_URL and APP_ROLE_PASSWORD
npm install
npm run db:setup
npm run dev
```

- API: `http://localhost:4000`
- Health: `http://localhost:4000/api/health`

`npm start` runs without `--watch`. Point [Clinic-Full-Demo](https://github.com/Moaz007Malik/Clinic-Full-Demo) at this server with `VITE_API_URL=http://localhost:4000`.

## Environment variables

Copy `.env.example` to `.env`. **Do not put secrets in the repo.**

| Name | Used for |
|------|----------|
| `PORT` | HTTP port (default `4000`) |
| `DATABASE_URL` | PostgreSQL connection string |
| `APP_ROLE_PASSWORD` | Password used when opening the app database role |
| `CORS_ORIGIN` | Extra allowed origins, comma-separated |
| `DEMO_PASSWORD` | Password applied to seeded demo users |
| `RESET_DEMO` | Set `1` to re-run the seed when data already exists |

`.env.example` also lists `JWT_SECRET`, `AI_BASE_URL`, `AI_API_KEY`, and `AI_MODEL`. Those names are not read by the current server code (sessions are database-backed; chart briefs and forecasts are computed from SQL).

## Author

**Moaz Munawar**

- Portfolio: [moazmalik.com](https://moazmalik.com)
- GitHub: [@Moaz007Malik](https://github.com/Moaz007Malik)
- LinkedIn: [linkedin.com/in/moaz-munawar](https://www.linkedin.com/in/moaz-munawar/)
