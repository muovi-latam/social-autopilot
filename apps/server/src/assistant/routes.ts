import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RedeemApprovalLinkResponse, SetupStatus } from '@social-autopilot/core';
import { redeemApprovalLinkBodySchema } from '@social-autopilot/core';
import { CLIENT_HEADER } from '../requestGuard.js';
import { StoreError } from '../store/errors.js';
import type { AssistantOps, ToolResult } from './operations.js';
import { runTool } from './operations.js';

/**
 * The local app's side of the assistant (issue #45):
 *
 * - `POST /assistant/tools/:name`: runs one assistant tool in this process, for the MCP server
 *   when this app holds the data folder. Only the tools of tools.ts exist here. The caller must
 *   send `x-social-autopilot-client: mcp` (a header a web page cannot send to another origin
 *   without a preflight this server never answers) to a loopback Host.
 * - `GET /setup`: the setup checklist (the "Set up" page; the same as `setup_status`).
 * - `POST /approval-links/redeem`: uses an approval link once; the page then opens the post.
 */

export { CLIENT_HEADER };
export const CLIENT_VALUE = 'mcp';

export interface AssistantRoutesDeps {
  ops: AssistantOps;
  setup(): Promise<SetupStatus>;
  redeem(token: string): Promise<RedeemApprovalLinkResponse>;
}

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const nameParams = z.object({ name: z.string().regex(/^[a-z_]{1,40}$/) });

export function registerAssistantRoutes(app: FastifyInstance, deps: AssistantRoutesDeps): void {
  app.post('/assistant/tools/:name', async (request, reply): Promise<ToolResult> => {
    if (request.headers[CLIENT_HEADER] !== CLIENT_VALUE) {
      return reply.code(403).send({ error: `missing ${CLIENT_HEADER} header` });
    }
    if (!LOOPBACK_HOST.test(request.headers.host ?? '')) {
      return reply.code(403).send({ error: 'only for this computer' });
    }
    const { name } = nameParams.parse(request.params);
    return runTool(deps.ops, name, request.body ?? {});
  });

  app.get('/setup', async () => deps.setup());

  app.post('/approval-links/redeem', async (request) => {
    const body = redeemApprovalLinkBodySchema.safeParse(request.body ?? {});
    if (!body.success) throw new StoreError('invalid', 'this approval link is not valid');
    return deps.redeem(body.data.token);
  });
}
