import { auth } from "@/auth";
import * as contactsService from "@/server/services/contacts";
import * as callsService from "@/server/services/calls";
import { getActiveDefaultPipelineStages } from "@/server/services/pipelineStages";
import { LlamadasClient } from "./LlamadasClient";
import { sortCallQueue } from "./callQueue";

export default async function LlamadasPage() {
  const [session, contacts, stages, callingStatuses, companyCallHistory] = await Promise.all([
    auth(),
    contactsService.listContactsForCurrentUser(),
    getActiveDefaultPipelineStages(),
    callsService.getCallingStatusForCurrentUser(),
    callsService.listCallsForCurrentUser(),
  ]);

  // Priority ordering ("Customers to Call" requirement) — see callQueue.ts
  // for the full group definitions and the documented tradeoff on why this
  // is an in-memory sort, not a SQL ORDER BY, for as long as this queue
  // stays unpaginated. Applied strictly AFTER contacts has already been
  // scoped/authorized by listContactsForCurrentUser() above — this never
  // changes which contacts an agent can see, only their display order.
  const queue = sortCallQueue(contacts.filter((c) => c.phone), new Date());
  const initialSelectedId = queue[0]?.id ?? null;

  const [initialContactResult, initialCalls] = await Promise.all([
    initialSelectedId ? contactsService.getContact(initialSelectedId) : undefined,
    initialSelectedId ? callsService.listCallsForContact(initialSelectedId) : [],
  ]);

  return (
    <LlamadasClient
      queue={queue}
      stages={stages}
      callingStatuses={callingStatuses}
      companyCallHistory={companyCallHistory}
      initialSelectedId={initialSelectedId}
      initialActivities={initialContactResult?.activities ?? []}
      initialCalls={initialCalls}
      currentUserId={session?.user.id ?? ""}
    />
  );
}
