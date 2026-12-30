import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  cleanSubagentsRpc,
  reviewDispatchRpc,
  subDispatchRpc,
  swarmDispatchRpc,
} from "./shared/contracts";
import { registerContextAlertHooks } from "./server/context-alert";
import {
  handleCleanSubagents,
  handleReviewDispatch,
  handleSubDispatch,
  handleSwarmDispatch,
  registerDispatchHooks,
} from "./server/dispatch";

export default function contribute(server: PluginServerContext) {
  // Zero-context guarantee: NEVER register `agent.open.before`, NEVER inject prompts or tools.
  const removeDispatchHooks = registerDispatchHooks(server);
  const removeContextHooks = registerContextAlertHooks(server);

  server.handle(swarmDispatchRpc, handleSwarmDispatch);
  server.handle(subDispatchRpc, handleSubDispatch);
  server.handle(reviewDispatchRpc, handleReviewDispatch);
  server.handle(cleanSubagentsRpc, handleCleanSubagents);

  return () => {
    removeDispatchHooks();
    removeContextHooks();
  };
}
