import { defineDynamic, defineInstructions } from "eve/instructions";
import { topicContext } from "../lib/topics-tool.ts";

export default defineDynamic({
  events: {
    "turn.started": async (_event, ctx) => {
      if (!ctx?.singleMessage) return null;
      const content = await topicContext(ctx);
      return content ? defineInstructions({ role: "user", content }) : null;
    },
  },
});
