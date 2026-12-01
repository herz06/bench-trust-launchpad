import { describe, expect, test } from "bun:test";
import { avatarSources, ownPicture } from "./avatar";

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

  test("one of the site's own pictures is taken by its path, and nothing else is", () => {
    // The Docs page's made-up members (public/media/pfp).
    expect(ownPicture("mira")).toBe("/media/pfp/mira.svg");
    expect(avatarSources("/media/pfp/mira.svg")).toEqual([
      "/media/pfp/mira.svg",
    ]);
    expect(avatarSources(ownPicture("guest-2"))).toEqual([
      "/media/pfp/guest-2.svg",
    ]);
    // Any other path stays what it was: no address, so nothing to try.
    for (const path of [
      "/media/pfp/",
      "/media/pfp/mira.png",
      "/media/pfp/Mira.svg",
      "/media/pfp/../ansem-clip-poster.jpg",
      "/media/pfp/a/b.svg",
      "/media/pfp/mira.svg?x=1",
      "/media/pfp/mira.svg#x",
      "/media/mira.svg",
      "/api/auth/config",
      "//pbs.twimg.com/media/pfp/mira.svg",
      "/\\pbs.twimg.com/media/pfp/mira.svg",
      " /media/pfp/mira.svg",
      "media/pfp/mira.svg",
    ])
      expect([path, avatarSources(path)]).toEqual([path, []]);
    // And a full address that ends like one is another site's picture, tried as given.
    expect(avatarSources("https://example.com/media/pfp/mira.svg")).toEqual([
      "https://example.com/media/pfp/mira.svg",
    ]);
  });
});
