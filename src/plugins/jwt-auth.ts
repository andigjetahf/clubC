import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env.js';
import { authRedis } from '../lib/clients.js';
import type { SchoolRole } from '../schemas/common.js';

export interface AuthenticatedUser {
  id: string;
  sessionId: string;
  jti: string;
  iat: number;
  username: string;
  name: string;
  email: string | null;
  schoolRole: SchoolRole;
  adOu: string | null;
  ver: number;
  rawToken: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthenticatedUser;
  }
}

const jwks = createRemoteJWKSet(new URL(env.AUTH_JWKS_URL));

async function isTokenRevoked(params: {
  jti: string;
  sessionId: string;
  userId: string;
  iat: number;
  roleVersion: number;
}): Promise<boolean> {
  if (authRedis.status === 'wait') {
    await authRedis.connect();
  }
  const [jtiFlag, sidFlag, userBefore, allowSidFlag, minRoleVer] = await authRedis.mget(
    `auth:revoked:jti:${params.jti}`,
    `auth:revoked:sid:${params.sessionId}`,
    `auth:revoked:user_before:${params.userId}`,
    `auth:allow_sid:${params.sessionId}`,
    `auth:min_role_ver:${params.userId}`,
  );
  if (jtiFlag !== null || sidFlag !== null) {
    return true;
  }
  if (minRoleVer !== null && params.roleVersion < Number(minRoleVer)) {
    return true;
  }
  if (userBefore !== null && params.iat <= Number(userBefore) && allowSidFlag === null) {
    return true;
  }
  return false;
}

export async function authenticateRequest(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const cookieToken = request.cookies?.access_token;
  const authHeader = request.headers.authorization;
  const bearerToken =
    typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : undefined;
  const token = cookieToken || bearerToken;

  if (!token) {
    return reply.code(401).send({
      code: 'UNAUTHENTICATED',
      message: 'Missing access token.',
      trace_id: request.id,
    });
  }

  let payload;
  try {
    ({ payload } = await jwtVerify(token, jwks, {
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
    }));
  } catch {
    return reply.code(401).send({
      code: 'INVALID_TOKEN',
      message: 'Access token is invalid or expired.',
      trace_id: request.id,
    });
  }

  const user: AuthenticatedUser = {
    id: String(payload.sub),
    sessionId: String(payload.sid),
    jti: String(payload.jti),
    iat: Number(payload.iat),
    username: String(payload.username),
    name: String(payload.name),
    email: payload.email ? String(payload.email) : null,
    schoolRole: payload.school_role as SchoolRole,
    adOu: payload.ad_ou ? String(payload.ad_ou) : null,
    ver: Number(payload.ver ?? 1),
    rawToken: token,
  };

  try {
    const revoked = await isTokenRevoked({
      jti: user.jti,
      sessionId: user.sessionId,
      userId: user.id,
      iat: user.iat,
      roleVersion: user.ver,
    });
    if (revoked) {
      return reply.code(401).send({
        code: 'TOKEN_REVOKED',
        message: 'Access token has been revoked.',
        trace_id: request.id,
      });
    }
  } catch {
    return reply.code(503).send({
      code: 'AUTH_STORE_UNAVAILABLE',
      message: 'Unable to verify token revocation status.',
      trace_id: request.id,
    });
  }

  request.user = user;
}

export function requireRoles(allowed: SchoolRole[]) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!request.user) {
      return reply.code(401).send({
        code: 'UNAUTHENTICATED',
        message: 'Authentication required.',
        trace_id: request.id,
      });
    }
    if (!allowed.includes(request.user.schoolRole)) {
      return reply.code(403).send({
        code: 'FORBIDDEN',
        message: 'Insufficient school role.',
        trace_id: request.id,
      });
    }
  };
}
