import { describe, expect, test } from "bun:test";
import { avatarSources } from "./avatar";

describe("the pictures to try for an avatar", () => {
  test("X's small picture: its 200px version first, then the one X gave", () => {
    expect(
      avatarSources("https://pbs.twimg.com/profile_images/1/lena_normal.jpg")
    ).toEqual([
      "https://pbs.twimg.com/profile_images/1/lena_200x200.jpg",
      "https://pbs.twimg.com/profile_images/1/lena_normal.jpg",
    ]);
  });

  test("a picture that isn't X's small one is taken as it is", () => {
    expect(
      avatarSources("https://pbs.twimg.com/profile_images/1/lena.jpg")
    ).toEqual(["https://pbs.twimg.com/profile_images/1/lena.jpg"]);
    expect(avatarSources("https://example.com/a_normal.png")).toEqual([
      "https://example.com/a_normal.png",
    ]);
  });

  test("no picture, or something that is no address: nothing to try", () => {
    expect(avatarSources(null)).toEqual([]);
    expect(avatarSources(undefined)).toEqual([]);
    expect(avatarSources("not an address")).toEqual([]);
  });
});
