import { describe, expect, it } from "vitest";
import {
  isLeftMarginAnnotation,
  isRightMarginAnnotation,
  marginSide,
} from "../../src/client/panels/marginSides";
import { type Annotation, AnnotationTypeSchema, AuthorSchema } from "../../src/shared/types";

const make = (author: string, type: string) => ({ author, type }) as unknown as Annotation;

describe("margin sides", () => {
  it.each([
    ["user", "note", "left"],
    ["user", "comment", "right"],
    ["user", "highlight", null],
    ["claude", "note", "left"],
    ["claude", "comment", "right"],
    ["claude", "highlight", null],
    // A .pmd file's own comments: private notes that came in with the file.
    ["import", "note", "right"],
    ["import", "comment", "right"],
    ["import", "highlight", "right"],
  ])("%s %s -> %s", (author, type, side) => {
    expect(marginSide(make(author, type))).toBe(side);
  });

  it("never puts one annotation on both sides", () => {
    for (const author of AuthorSchema.options) {
      for (const type of AnnotationTypeSchema.options) {
        const a = make(author, type);
        expect(
          isLeftMarginAnnotation(a) && isRightMarginAnnotation(a),
          `${author} ${type} is drawn in both margins`,
        ).toBe(false);
      }
    }
  });
});
