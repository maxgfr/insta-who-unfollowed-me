import { IgApiClient } from 'instagram-private-api';
import { getUnfollowers } from './insta';
import { config } from './config';

const SESSION = '123456789%3AabcdefghijklmnopQRST%3A5%3Axyz';

/** A feed that serves the usernames in pages, as Instagram does. */
function fakeFeed(usernames: string[], pageSize = 2) {
  let served = 0;
  return {
    items: jest.fn(async () => {
      const page = usernames.slice(served, served + pageSize);
      served += pageSize;
      return page.map((username) => ({ username }));
    }),
    isMoreAvailable: () => served < usernames.length,
  };
}

describe('getUnfollowers', () => {
  const originalDelay = config.rateLimit.minDelay;

  /** Runs with fake feeds in place of the network. */
  async function run(followers: string[], following: string[], limit?: number) {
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
});
