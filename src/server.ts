import crypto from 'node:crypto';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { env } from './config/env.js';
import { authRedis, db, redis } from './lib/clients.js';
import { startMaintenanceWorker } from './lib/worker.js';
import { registerErrorHandler } from './plugins/error-handler.js';
import { healthRoutes } from './routes/health.js';
import { clubRoutes } from './routes/clubs.js';
import { contentRoutes } from './routes/content.js';
import { projectRoutes } from './routes/projects.js';
import { uploadRoutes } from './routes/uploads.js';
import { internalRoutes } from './routes/internal.js';
import { departmentRoutes } from './routes/departments.js';
import { policyRoutes } from './routes/policies.js';
import { equipmentRoutes } from './routes/equipment.js';
import { reportRoutes } from './routes/reports.js';
import { schoolMaterialRoutes } from './routes/school-materials.js';
import { quizRoutes } from './routes/quizzes.js';
import { levelRoutes } from './routes/levels.js';
import { purchaseOrderRoutes } from './routes/purchase-orders.js';
import { equipmentReservationRoutes } from './routes/equipment-reservations.js';
import { catalogRoutes } from './routes/catalog.js';
import { projectManualRoutes } from './routes/project-manual.js';

async function buildServer() {
  const app = Fastify({
    logger: { level: env.LOG_LEVEL },
    trustProxy: true,
    genReqId: (req) => {
      const existing = req.headers['x-request-id'];
      return typeof existing === 'string' && existing.length > 0
        ? existing
        : crypto.randomUUID();
    },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, { origin: env.CORS_ORIGIN, credentials: true });
  await app.register(cookie);

  if (env.ENABLE_SWAGGER) {
    await app.register(swagger, {
      openapi: {
        info: {
          title: 'School Clubs — clubC API',
          version: '0.1.0',
          description:
            'Academic years, clubs, enrollment, modules, materials, projects, submissions, evaluations, and MinIO uploads.',
        },
      },
      transform: jsonSchemaTransform,
    });
    await app.register(swaggerUi, { routePrefix: '/docs' });
  }

  registerErrorHandler(app);
  await app.register(healthRoutes);
  await app.register(internalRoutes);
  await app.register(departmentRoutes);
  await app.register(clubRoutes);
  await app.register(contentRoutes);
  await app.register(projectRoutes);
  await app.register(uploadRoutes);
  await app.register(policyRoutes);
  await app.register(equipmentRoutes);
  await app.register(reportRoutes);
  await app.register(schoolMaterialRoutes);
  await app.register(quizRoutes);
  await app.register(levelRoutes);
  await app.register(purchaseOrderRoutes);
  await app.register(equipmentReservationRoutes);
  await app.register(catalogRoutes);
  await app.register(projectManualRoutes);

  let workerHandle: { stop: () => Promise<void> } | null = null;
  app.addHook('onReady', async () => {
    try {
      workerHandle = await startMaintenanceWorker(app.log);
    } catch (err) {
      app.log.warn({ err }, 'Could not start BullMQ maintenance worker at startup; API remains online.');
    }
  });

  app.addHook('onClose', async () => {
    await Promise.allSettled([
      workerHandle ? workerHandle.stop() : Promise.resolve(),
      db.end(),
      redis.quit(),
      authRedis.quit(),
    ]);
  });

  return app;
}

const server = await buildServer();
await server.listen({ host: env.HOST, port: env.PORT });
