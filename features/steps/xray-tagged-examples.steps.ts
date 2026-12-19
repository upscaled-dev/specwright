import { expect } from "@playwright/test";
import { createBdd } from "playwright-bdd";

const { Given } = createBdd();

Given("the result is {word}", async ({ $testInfo }, value: string) => {
  expect($testInfo.title === "Declined card" ? ["fail"] : ["pass", "retry"]).toContain(value);
  expect($testInfo.tags.filter((tag) => tag.startsWith("@TEST_APEX-"))).toHaveLength(1);
});
