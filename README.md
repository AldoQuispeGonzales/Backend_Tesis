# PPP BackEnd (Node.js + Express + PostgreSQL)

API para el proyecto `Sistema_Transporte`.

## Requisitos

- Node.js 18+ (recomendado 20+)
- PostgreSQL
- Base de datos `Sistema_Transporte` con el esquema ejecutado desde `db/sistema_transporte.sql`

## Configuración

1. Copia `.env.example` a `.env` y ajusta credenciales.
2. Instala dependencias:

```bash
npm install
```

3. Levanta el servidor:

```bash
npm start
```

### Variables recomendadas para producción

- `NODE_ENV=production`
- `HOST=0.0.0.0`
- `PORT` asignado por la plataforma (Render/Railway/Fly/etc.) o fijo si aplica
- `JWT_SECRET` obligatorio (si no se define, el backend falla al iniciar en producción)
- `CORS_ORIGIN` opcional:
  - si lo defines, usa lista separada por comas o `*`
  - si lo dejas vacío, en producción se permite automáticamente solo el mismo host de la petición
- `PGSSLMODE` opcional (`disable`, `require`, `no-verify`), también puede venir en `DATABASE_URL` como `sslmode`
- `MAPBOX_PUBLIC_TOKEN` opcional (token público para mapa/geocodificación del frontend)

## Docker (producción)

1. Crea tu `.env` a partir de `.env.example` y completa credenciales.
2. Construye imagen:

```bash
docker compose build
```

3. Levanta contenedor:

```bash
docker compose up -d
```

4. Verifica salud:

```bash
curl http://localhost:3000/api/health
```

5. Logs:

```bash
docker compose logs -f backend
```

También tienes scripts npm equivalentes: `npm run docker:build`, `npm run docker:up`, `npm run docker:down`, `npm run docker:logs`.

## Endpoints (resumen)

- `GET /api/health`
- Series:
  - `GET /api/document-series`
  - `POST /api/document-series/check-password`
  - `POST /api/document-series/set`
  - `POST /api/document-series/allocate`
- Clientes: `GET/POST /api/clients`, `PUT/DELETE /api/clients/:id`
- Vehículos: `GET/POST /api/vehicles`, `PUT/DELETE /api/vehicles/:id`
- Choferes: `GET/POST /api/drivers`, `PUT/DELETE /api/drivers/:id`
- Pedidos:
  - `GET/POST /api/orders`, `PUT/DELETE /api/orders/:id`
  - `POST /api/orders/:id/assign`
  - `POST /api/orders/:id/status`
  - `GET /api/orders/:id/events`
- Facturación:
  - `GET/POST /api/billing-documents`, `PUT/DELETE /api/billing-documents/:id`
- Config:
  - `GET/PUT /api/config/company`
  - `GET/PUT /api/config/igv`
  - `GET/PUT /api/config/certificate`
  - `GET/PUT /api/config/sunat`
- Seguridad:
  - `GET /api/roles`, `GET /api/permissions`
  - `GET/POST /api/users`, `PUT/DELETE /api/users/:id`

## Swagger

- Swagger UI: `http://localhost:3000/api-docs`
- OpenAPI JSON: `http://localhost:3000/openapi.json`

## Notas

- No incluye autenticación/login todavía. Los endpoints de series validan el password contra la BD.
- Para despliegue separado frontend/backend, configura `CORS_ORIGIN` explícitamente con el dominio del frontend.
