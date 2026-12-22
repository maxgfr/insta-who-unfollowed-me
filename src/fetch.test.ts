import { IgApiClient } from 'instagram-private-api';
import { getUnfollowers } from './insta';
import { config } from './config';

const SESSION = '123456789%3AabcdefghijklmnopQRST%3A5%3Axyz';

type Account = string | { pk: number | string; username: string };

/** A feed that serves the accounts in pages, as Instagram does. */
function fakeFeed(accounts: Account[], pageSize = 2) {
  let served = 0;
  return {
    items: jest.fn(async () => {
      const page = accounts.slice(served, served + pageSize);
      served += pageSize;
      return page.map((account) =>
        typeof account === 'string' ? { username: account } : account,
      );
    }),
    isMoreAvailable: () => served < accounts.length,
  };
}

describe('getUnfollowers', () => {
  const originalDelay = config.rateLimit.minDelay;

  /** Runs with fake feeds in place of the network. */
  async function run(
    followers: Account[],
    following: Account[],
    limit?: number,
  ) {
    const followingFeed = fakeFeed(following);
    const feeds = Object.getPrototypeOf(new IgApiClient().feed);
    jest
      .spyOn(feeds, 'accountFollowers')
      .mockReturnValue(fakeFeed(followers) as never);
    jest
      .spyOn(feeds, 'accountFollowing')
      .mockReturnValue(followingFeed as never);
    const result = await getUnfollowers('', '', { sessionId: SESSION, limit });
    return { result, pages: followingFeed.items.mock.calls.length };
  }

  beforeAll(() => {
    (config.rateLimit as { minDelay: number }).minDelay = 0;
    jest.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterAll(() => {
    (config.rateLimit as { minDelay: number }).minDelay = originalDelay;
    jest.restoreAllMocks();
  });

  it('lists the accounts that do not follow back', async () => {
    const { result } = await run(['a', 'b', 'c'], ['c', 'd', 'a', 'e', 'f']);
    expect(result).toEqual({
      unfollowers: ['d', 'e', 'f'],
      stats: {
        followers: 3,
        following: 5,
        unfollowers: 3,
        mutual: 2,
        ratio: 0.6,
      },
    });
  });

  it('does not accuse a follower who is beyond the limit', async () => {
    const { result, pages } = await run(
      ['a', 'b', 'c', 'd', 'e'],
      ['e', 'x', 'd', 'y'],
      2,
    );
    expect(result.unfollowers).toEqual(['x']);
    // The accounts you follow stop at the limit
    expect(pages).toBe(1);
  });

  it('says when the limit left accounts out, and gives no ratio then', async () => {
    const { result } = await run(['b', 'a'], ['a', 'x'], 1);
    expect(result).toEqual({
      unfollowers: [],
      partial: true,
      stats: {
        followers: 2,
        following: 1,
        unfollowers: 0,
        mutual: 1,
        ratio: null,
      },
    });
  });

  it('is complete when the limit is not reached, or is the exact count', async () => {
    const complete = await run(['b', 'a'], ['a', 'x']);
    expect(complete.result.stats.ratio).toBe(1);
    for (const limit of [2, 3]) {
      const { result } = await run(['b', 'a'], ['a', 'x'], limit);
      expect(result).toEqual(complete.result);
    }
  });

  it('counts an account once, even when it is on two pages', async () => {
    const { result } = await run(['a', 'b', 'a'], ['z', 'a', 'z', 'y']);
    expect(result).toEqual({
      unfollowers: ['z', 'y'],
      stats: {
        followers: 2,
        following: 3,
        unfollowers: 2,
        mutual: 1,
        ratio: 2 / 3,
      },
    });
  });

  it('recognizes an account whose name changed between the two lists', async () => {
    const { result } = await run(
      [{ pk: '17841400000000001', username: 'old_name' }],
      [
        { pk: '17841400000000001', username: 'new_name' },
        { pk: 2, username: 'old_name' },
      ],
    );
    expect(result.unfollowers).toEqual(['old_name']);
    expect(result.stats.mutual).toBe(1);
  });
});
