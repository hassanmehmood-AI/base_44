import { test } from "node:test";
import assert from "node:assert/strict";
import { getDefaultNewLeadStageId } from "./pipeline";

// Pure in-memory tests — no database, no network. Shared by the Add/Edit
// Contact form (CrmClient.tsx), email.ts's and whatsapp.ts's
// createContactAndLinkConversation, so a regression here would silently
// break the default stage for three different "create a new contact" flows
// at once — this is the one function all three now depend on.

test("getDefaultNewLeadStageId: picks the NUEVO_LEAD stage regardless of its position in the array", () => {
  const stages = [
    { id: "contacted", key: "CONTACTADO" },
    { id: "new-lead", key: "NUEVO_LEAD" },
    { id: "client", key: "CLIENTE" },
  ];
  assert.equal(getDefaultNewLeadStageId(stages), "new-lead");
});

test("getDefaultNewLeadStageId: NUEVO_LEAD at position 0 is still picked correctly", () => {
  const stages = [
    { id: "new-lead", key: "NUEVO_LEAD" },
    { id: "contacted", key: "CONTACTADO" },
  ];
  assert.equal(getDefaultNewLeadStageId(stages), "new-lead");
});

test("getDefaultNewLeadStageId: falls back to stages[0] when NUEVO_LEAD is missing/deactivated — never leaves a create flow without a stage", () => {
  const stages = [
    { id: "contacted", key: "CONTACTADO" },
    { id: "client", key: "CLIENTE" },
  ];
  assert.equal(getDefaultNewLeadStageId(stages), "contacted");
});

test("getDefaultNewLeadStageId: an empty array returns undefined, never throws", () => {
  assert.equal(getDefaultNewLeadStageId([]), undefined);
});
