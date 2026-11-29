import { describe, expect, it } from "vitest";
import { describeValidationFailure } from "./validationDetails";

describe("describeValidationFailure", () => {
  it("surfaces the reason the API already sent for a discontinued test", () => {
    const err = {
      message: "Invalid request",
      details: [
        {
          path: ["testIds"],
          message: "One or more testIds refer to discontinued (inactive) tests: 105",
        },
      ],
    };
    expect(describeValidationFailure(err)).toBe(
      "One or more testIds refer to discontinued (inactive) tests: 105",
    );
  });

  it("joins up to three reasons and counts the rest", () => {
    const err = {
      details: [1, 2, 3, 4, 5].map((n) => ({ message: `reason ${n}` })),
    };
    expect(describeValidationFailure(err)).toBe("reason 1; reason 2; reason 3 (+2 more)");
  });

  it("returns null when there is nothing a person can read", () => {
    expect(describeValidationFailure(new Error("boom"))).toBeNull();
    expect(describeValidationFailure({ details: {} })).toBeNull();
    expect(describeValidationFailure({ details: [] })).toBeNull();
    expect(describeValidationFailure({ details: [{ path: ["x"] }] })).toBeNull();
    expect(describeValidationFailure(null)).toBeNull();
  });

  it("skips blank and non-string messages instead of rendering empty text", () => {
    const err = { details: [{ message: "  " }, { message: 42 }, { message: "kept" }] };
    expect(describeValidationFailure(err)).toBe("kept");
  });
});
