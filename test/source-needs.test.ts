import { describe, expect, it } from "vitest";
import { sourceNeedsOf, type SourceNeed } from "../src/structural/source-needs.js";

const whole = (text: string): SourceNeed => ({ text, whole: true });
const part = (text: string): SourceNeed => ({ text, whole: false });

/** The needs of a pattern in a fixed order, so that a list compares as a set. */
function needs(pattern: string, fixed: boolean): SourceNeed[] | null {
  const found = sourceNeedsOf(pattern, fixed);
  return found === null
    ? null
    : [...found].sort((left, right) => (left.text < right.text ? -1 : left.text > right.text ? 1 : 0));
}

describe("what a fixed text needs of a file", () => {
  it("is a part of a word when the text can go on at either end", () => {
    expect(needs("SaveScore", true)).toEqual([part("SaveScore")]);
    // A number is a word like any other, and `0x1F` is one run.
    expect(needs("40404", true)).toEqual([part("40404")]);
    expect(needs("0x1F", true)).toEqual([part("0x1F")]);
  });

  it("is a whole word when other characters stand on both sides of it", () => {
    expect(needs(".Dispose(", true)).toEqual([whole("Dispose")]);
    expect(needs("x = 5;", true)).toEqual([whole("5")]);
    // The longest text is the one fewest files hold.
    expect(needs("local function Save", true)).toEqual([whole("function")]);
    expect(needs("a.OnSaveScoreDone(", true)).toEqual([whole("OnSaveScoreDone")]);
    // A part at an end is used when it is longer than the whole words.
    expect(needs("a.b.HandleRawFrame", true)).toEqual([part("HandleRawFrame")]);
  });

  it("is nothing when no run is long enough to tell files apart", () => {
    expect(needs("ab", true)).toBeNull();
    expect(needs("->", true)).toBeNull();
    expect(needs("a-b", true)).toBeNull();
    expect(needs("", true)).toBeNull();
    // A run longer than a word can be is in no index.
    expect(needs("x".repeat(65), true)).toBeNull();
    expect(needs(` ${"x".repeat(65)} `, true)).toBeNull();
  });

  it("reads no regular expression into a fixed text", () => {
    expect(needs("spec|built", true)).toEqual([part("built")]);
    expect(needs("\\bName\\b", true)).toEqual([whole("bName")]);
    expect(needs("a.*b", true)).toBeNull();
  });

  it("is two adjacent CJK characters, which the index stores as they are", () => {
    expect(needs("视频", true)).toEqual([whole("视频")]);
    expect(needs("领取奖励", true)).toEqual([whole("领取")]);
    // One such character alone is no term.
    expect(needs("视", true)).toBeNull();
    // A longer run of letters tells more files apart than a pair.
    expect(needs("视频SaveScore", true)).toEqual([part("SaveScore")]);
    expect(needs("ab视频", true)).toEqual([whole("视频")]);
  });
});

describe("what a regular expression needs of a file", () => {
  it("is one need for each alternative", () => {
    expect(needs("SaveScore|ArcadeScore", false)).toEqual([part("ArcadeScore"), part("SaveScore")]);
    expect(needs("40404|retry_ok", false)).toEqual([part("40404"), part("retry_ok")]);
    expect(needs("(Join|Leave)RoomLobby", false)).toEqual([part("RoomLobby")]);
    expect(needs("(?:Join|Leave)", false)).toEqual([part("Join"), part("Leave")]);
  });

  it("is nothing when one alternative needs nothing", () => {
    expect(needs("SaveScore|ab", false)).toBeNull();
    expect(needs("SaveScore|", false)).toBeNull();
    expect(needs("SaveScore|.*", false)).toBeNull();
    expect(needs("foo(|bar)x", false)).toEqual([part("foo")]);
    expect(needs("(|bar)", false)).toBeNull();
  });

  it("takes a word between edges or other characters as a whole word", () => {
    expect(needs("\\bHandleRawFrame\\b", false)).toEqual([whole("HandleRawFrame")]);
    expect(needs("^import\\b", false)).toEqual([whole("import")]);
    expect(needs("\\bend$", false)).toEqual([whole("end")]);
    expect(needs("\\.Dispose\\(", false)).toEqual([whole("Dispose")]);
    expect(needs("\\b(?:left|right|both|Left)\\??\\.Dispose\\(", false)).toEqual([whole("Dispose")]);
    // An edge on one side only leaves the other side open.
    expect(needs("\\bHandle", false)).toEqual([part("Handle")]);
    expect(needs("Frame\\b", false)).toEqual([part("Frame")]);
  });

  it("takes a run next to anything that can match a name character as a part", () => {
    expect(needs("Handle\\w+Frame", false)).toEqual([part("Handle")]);
    expect(needs("function\\s+\\w+SaveScore", false)).toEqual([part("SaveScore")]);
    // Of two runs the longer one is named.
    expect(needs("Save.Score", false)).toEqual([part("Score")]);
    expect(needs("Score.Save", false)).toEqual([part("Score")]);
    expect(needs("[Ss]aveScore", false)).toEqual([part("aveScore")]);
    expect(needs("SaveScores?", false)).toEqual([part("SaveScore")]);
    expect(needs("JoinRoomLobby\\(|JoinRoomLobby\\s*=", false)).toEqual([part("JoinRoomLobby")]);
    expect(needs("(?<=x)SaveScore(?!y)", false)).toEqual([part("SaveScore")]);
    expect(needs("\\BSaveScore", false)).toEqual([part("SaveScore")]);
  });

  it("needs nothing of what may be left out, and one need of what stands at least once", () => {
    expect(needs("(SaveScore)?", false)).toBeNull();
    expect(needs("(SaveScore)*x", false)).toBeNull();
    expect(needs("(?:SaveScore)+", false)).toEqual([part("SaveScore")]);
    expect(needs("(?:SaveScore){2,}", false)).toEqual([part("SaveScore")]);
    expect(needs("(?:SaveScore){0,2}", false)).toBeNull();
    expect(needs("(Save|Mini)+Score", false)).toEqual([part("Score")]);
    expect(needs("o+ps", false)).toBeNull();
    // The last character before a repeat belongs to the repeat.
    expect(needs("Scoreo*", false)).toEqual([part("Score")]);
    expect(needs("Score{2}", false)).toEqual([part("Scor")]);
  });

  it("reads through a group of one sequence as if it were not there", () => {
    expect(needs("(SaveScore)", false)).toEqual([part("SaveScore")]);
    expect(needs("Save(?:Score)Done", false)).toEqual([part("SaveScoreDone")]);
    expect(needs("\\.(?<name>Dispose)\\(", false)).toEqual([whole("Dispose")]);
    // A group that holds nothing still parts the runs on its sides.
    expect(needs("Save()Score", false)).toEqual([part("Score")]);
  });

  it("reads an escaped character as that character", () => {
    expect(needs("a\\.b\\.SaveScore\\(", false)).toEqual([whole("SaveScore")]);
    expect(needs("\\x53aveScore", false)).toEqual([part("SaveScore")]);
    expect(needs("\\u0053aveScore", false)).toEqual([part("SaveScore")]);
    expect(needs("\\tSaveScore\\t", false)).toEqual([whole("SaveScore")]);
    expect(needs("Save\\_Score", false)).toEqual([part("Save_Score")]);
    // A brace that counts nothing is a brace.
    expect(needs("{SaveScore}", false)).toEqual([whole("SaveScore")]);
    expect(needs("x{,5}SaveScore", false)).toEqual([part("SaveScore")]);
    expect(needs("x{,5}SaveScore;", false)).toEqual([whole("SaveScore")]);
  });

  it("reads two adjacent CJK characters as a term", () => {
    expect(needs("视频|SaveScore", false)).toEqual([part("SaveScore"), whole("视频")]);
    expect(needs("领取.奖励", false)).toEqual([whole("领取")]);
    expect(needs("领?取", false)).toBeNull();
  });

  it("gives up on what it does not know", () => {
    expect(needs("\\p{Lu}SaveScore", false)).toBeNull();
    expect(needs("\\cJSaveScore", false)).toBeNull();
    expect(needs("(?i:save)Score", false)).toBeNull();
    expect(needs("SaveScore\\", false)).toBeNull();
    expect(needs("(SaveScore", false)).toBeNull();
    expect(needs("SaveScore)", false)).toBeNull();
    expect(needs("[SaveScore", false)).toBeNull();
    expect(needs("\\01SaveScore", false)).toBeNull();
    expect(needs("*SaveScore", false)).toBeNull();
    expect(needs("\\b+SaveScore", false)).toBeNull();
  });

  it("names only texts that every match holds", () => {
    // Each pattern is matched against texts built to hold a match; every
    // match has to hold one of the named texts, a whole one between two
    // characters that are not of a name.
    const cases: Array<[string, string[]]> = [
      ["\\b(?:left|right|both|Left)\\??\\.Dispose\\(", ["left.Dispose(", "x = both?.Dispose()", "Left.Dispose( "]],
      ["Handle\\w+Frame", ["HandleRawFrame", "OnHandleCsFrameDone", "_HandleXFrame9"]],
      ["(Join|Leave)RoomLobby", ["JoinRoomLobby", "DoLeaveRoomLobbyNow"]],
      ["[Ss]aveScore", ["SaveScore", "OnsaveScores"]],
      ["\\bend$", ["the end", "end"]],
      ["40404|retry_ok", ["940404", "x_retry_ok_y"]],
      ["Scoreo*", ["Score", "Scoreoo", "MyScores"]],
    ];
    for (const [pattern, texts] of cases) {
      const found = sourceNeedsOf(pattern, false);
      expect(found, pattern).not.toBeNull();
      for (const text of texts) {
        const match = new RegExp(pattern).exec(text);
        expect(match, `${pattern} on ${text}`).not.toBeNull();
        const held = (found ?? []).some((need) => {
          const at = (match?.[0] ?? "").indexOf(need.text);
          if (at < 0) return false;
          if (!need.whole) return true;
          const start = (match?.index ?? 0) + at;
          const before = text[start - 1] ?? " ";
          const after = text[start + need.text.length] ?? " ";
          return !/\w/.test(before) && !/\w/.test(after);
        });
        expect(held, `${pattern} on ${text}`).toBe(true);
      }
    }
  });
});
