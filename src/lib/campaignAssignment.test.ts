import { test } from "node:test";
import assert from "node:assert/strict";
import {
  findCampaignsNeedingReassignmentConfirmation,
  validateCampaignsBelongToCompany,
  validateManagerCompanySelection,
} from "./campaignAssignment";

// Pure logic only — no database, no network, no session (same idiom as
// zadarmaExtensionOnboarding's evaluateReactivation tests).

test("findCampaignsNeedingReassignmentConfirmation: an unowned selected campaign never needs confirmation", () => {
  const campaigns = [{ id: "c1", ownerId: null }];
  assert.deepEqual(findCampaignsNeedingReassignmentConfirmation(campaigns, ["c1"]), []);
});

test("findCampaignsNeedingReassignmentConfirmation: a selected campaign owned by someone else needs confirmation (Manager creation — no excludeOwnerId)", () => {
  const campaigns = [{ id: "c1", ownerId: "manager-a" }];
  assert.deepEqual(findCampaignsNeedingReassignmentConfirmation(campaigns, ["c1"]), campaigns);
});

test("findCampaignsNeedingReassignmentConfirmation: a campaign already owned by the excluded manager never needs confirmation (re-adding your own campaign)", () => {
  const campaigns = [{ id: "c1", ownerId: "manager-a" }];
  assert.deepEqual(findCampaignsNeedingReassignmentConfirmation(campaigns, ["c1"], "manager-a"), []);
});

test("findCampaignsNeedingReassignmentConfirmation: a campaign owned by a DIFFERENT manager than excludeOwnerId still needs confirmation", () => {
  const campaigns = [{ id: "c1", ownerId: "manager-b" }];
  assert.deepEqual(findCampaignsNeedingReassignmentConfirmation(campaigns, ["c1"], "manager-a"), campaigns);
});

test("findCampaignsNeedingReassignmentConfirmation: only selected ids are considered, never the whole list", () => {
  const campaigns = [
    { id: "c1", ownerId: "manager-a" },
    { id: "c2", ownerId: "manager-b" },
  ];
  assert.deepEqual(findCampaignsNeedingReassignmentConfirmation(campaigns, ["c1"]), [campaigns[0]]);
});

test("findCampaignsNeedingReassignmentConfirmation: accepts a Set as well as an array for selectedIds", () => {
  const campaigns = [{ id: "c1", ownerId: "manager-a" }];
  assert.deepEqual(findCampaignsNeedingReassignmentConfirmation(campaigns, new Set(["c1"])), campaigns);
});

test("validateCampaignsBelongToCompany: empty selection is always valid — zero or multiple campaigns is allowed", () => {
  assert.deepEqual(validateCampaignsBelongToCompany([], [], "company-a"), { ok: true });
});

test("validateCampaignsBelongToCompany: every requested campaign found and in the right company succeeds", () => {
  const found = [
    { id: "c1", companyId: "company-a" },
    { id: "c2", companyId: "company-a" },
  ];
  assert.deepEqual(validateCampaignsBelongToCompany(found, ["c1", "c2"], "company-a"), { ok: true });
});

test("validateCampaignsBelongToCompany: a requested id that doesn't exist is rejected, never silently ignored", () => {
  const found = [{ id: "c1", companyId: "company-a" }];
  const result = validateCampaignsBelongToCompany(found, ["c1", "c2-does-not-exist"], "company-a");
  assert.equal(result.ok, false);
});

test("validateCampaignsBelongToCompany: a campaign belonging to a DIFFERENT company is rejected — the cross-company-assignment prevention", () => {
  const found = [
    { id: "c1", companyId: "company-a" },
    { id: "c2", companyId: "company-OTHER" },
  ];
  const result = validateCampaignsBelongToCompany(found, ["c1", "c2"], "company-a");
  assert.equal(result.ok, false);
});

test("validateCampaignsBelongToCompany: duplicate requested ids never produce a false 'not found'", () => {
  const found = [{ id: "c1", companyId: "company-a" }];
  assert.deepEqual(validateCampaignsBelongToCompany(found, ["c1", "c1"], "company-a"), { ok: true });
});

test("validateManagerCompanySelection: no company selected is rejected for any creator role", () => {
  assert.equal(validateManagerCompanySelection("DIRECTOR", ["company-a"], undefined).ok, false);
  assert.equal(validateManagerCompanySelection("SUPERUSER", [], undefined).ok, false);
});

test("validateManagerCompanySelection: a Director selecting one of their OWN companies succeeds", () => {
  const result = validateManagerCompanySelection("DIRECTOR", ["company-a", "company-b"], "company-b");
  assert.deepEqual(result, { ok: true, companyId: "company-b" });
});

test("validateManagerCompanySelection: a Director with multiple companies selecting a company they do NOT have is rejected — the cross-company-assignment prevention", () => {
  const result = validateManagerCompanySelection("DIRECTOR", ["company-a", "company-b"], "company-OTHER");
  assert.equal(result.ok, false);
});

test("validateManagerCompanySelection: a Director is never silently defaulted to 'all of their companies' — exactly one is validated, never a list", () => {
  const result = validateManagerCompanySelection("DIRECTOR", ["company-a", "company-b"], "company-a");
  assert.deepEqual(result, { ok: true, companyId: "company-a" });
});

test("validateManagerCompanySelection: a Superuser's requested company is accepted here regardless of any company list — the real existence check happens separately against the DB", () => {
  const result = validateManagerCompanySelection("SUPERUSER", [], "any-company-id");
  assert.deepEqual(result, { ok: true, companyId: "any-company-id" });
});
