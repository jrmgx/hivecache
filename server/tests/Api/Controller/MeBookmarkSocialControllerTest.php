<?php

namespace App\Tests\Api\Controller;

use App\Entity\Bookmark;
use App\Factory\AccountFactory;
use App\Factory\BookmarkFactory;
use App\Factory\InstanceTagFactory;
use App\Factory\UserTagFactory;
use App\Factory\UserTimelineEntryFactory;
use App\Tests\BaseApiTestCase;
use Doctrine\Common\Collections\ArrayCollection;

class MeBookmarkSocialControllerTest extends BaseApiTestCase
{
    public function testGetTimelineReturnsBookmarks(): void
    {
        [$user, $token] = $this->createAuthenticatedUserAccount('testuser', 'test');

        $account = AccountFactory::createOneWithUsernameAndInstance('otheruser');
        $bookmark = BookmarkFactory::createOne([
            'account' => $account,
            'isPublic' => true,
        ]);
        UserTimelineEntryFactory::createOne([
            'bookmark' => $bookmark,
            'owner' => $user,
        ]);

        $this->assertUnauthorized('GET', '/users/me/bookmarks/social/timeline');

        $this->request('GET', '/users/me/bookmarks/social/timeline', ['auth_bearer' => $token]);
        $this->assertResponseIsSuccessful();

        $json = $this->getResponseArray();

        $this->assertArrayHasKey('collection', $json);
        $this->assertIsArray($json['collection']);
        $this->assertGreaterThanOrEqual(1, \count($json['collection']), 'Timeline should have at least one bookmark');
        $this->assertBookmarkCollection($json['collection'], private: false);
    }

    public function testGetTimelineReturnsBookmarksFilteredByInstanceTag(): void
    {
        [$user, $token] = $this->createAuthenticatedUserAccount('testuser', 'test');

        $account = AccountFactory::createOneWithUsernameAndInstance('otheruser');
        $tag = InstanceTagFactory::createOne(['name' => 'Timeline Filter Tag']);
        $bookmarkWithTag = BookmarkFactory::createOne([
            'account' => $account,
            'isPublic' => true,
            'instanceTags' => new ArrayCollection([$tag]),
        ]);
        $bookmarkWithoutTag = BookmarkFactory::createOne([
            'account' => $account,
            'isPublic' => true,
        ]);
        UserTimelineEntryFactory::createOne([
            'bookmark' => $bookmarkWithTag,
            'owner' => $user,
        ]);
        UserTimelineEntryFactory::createOne([
            'bookmark' => $bookmarkWithoutTag,
            'owner' => $user,
        ]);

        $this->request('GET', '/users/me/bookmarks/social/timeline?tags=' . $tag->slug, ['auth_bearer' => $token]);
        $this->assertResponseIsSuccessful();

        $json = $this->getResponseArray();
        $this->assertArrayHasKey('collection', $json);
        $this->assertIsArray($json['collection']);
        $bookmarkIds = array_column($json['collection'], 'id');
        $this->assertContains($bookmarkWithTag->id, $bookmarkIds);
        $this->assertNotContains($bookmarkWithoutTag->id, $bookmarkIds);
    }

    public function testGetTagBookmarksReturnsBookmarks(): void
    {
        [, $token] = $this->createAuthenticatedUserAccount('testuser', 'test');

        $account = AccountFactory::createOneWithUsernameAndInstance('otheruser');
        $tag = InstanceTagFactory::createOne(['name' => 'Tag Extern Social']);
        BookmarkFactory::createOne([
            'account' => $account,
            'isPublic' => true,
            'instanceTags' => new ArrayCollection([$tag]),
        ]);

        $this->assertUnauthorized('GET', '/users/me/bookmarks/social/tag/' . $tag->slug);

        $this->client->enableProfiler();
        $this->request('GET', '/users/me/bookmarks/social/tag/' . $tag->slug, ['auth_bearer' => $token]);
        $this->assertResponseIsSuccessful();

        $json = $this->getResponseArray();

        $this->assertArrayHasKey('collection', $json);
        $this->assertIsArray($json['collection']);
        $this->assertGreaterThanOrEqual(1, \count($json['collection']), 'Tag bookmarks should have at least one bookmark');
        $this->assertBookmarkCollection($json['collection'], false); // false because it's public bookmarks
    }

    public function testGetTagBookmarksHidesPrivateAndOutdatedBookmarks(): void
    {
        [, $token] = $this->createAuthenticatedUserAccount('testuser', 'test');

        $account = AccountFactory::createOneWithUsernameAndInstance('otheruser');
        $tag = InstanceTagFactory::createOne(['name' => 'Tag With Private']);
        $attributes = ['account' => $account, 'instanceTags' => new ArrayCollection([$tag])];
        $publicBookmark = BookmarkFactory::createOne([...$attributes, 'isPublic' => true]);
        BookmarkFactory::createOne([...$attributes, 'isPublic' => false]);
        BookmarkFactory::createOne([...$attributes, 'isPublic' => true, 'outdated' => true]);

        $this->request('GET', '/users/me/bookmarks/social/tag/' . $tag->slug, ['auth_bearer' => $token]);
        $this->assertResponseIsSuccessful();

        $this->assertSame([$publicBookmark->id], array_column($this->getResponseArray()['collection'], 'id'));
    }

    public function testGetTimelineHidesBookmarksThatBecamePrivate(): void
    {
        [$user, $token] = $this->createAuthenticatedUserAccount('testuser', 'test');

        $bookmark = BookmarkFactory::createOne([
            'account' => AccountFactory::createOneWithUsernameAndInstance('otheruser'),
            'isPublic' => false,
        ]);
        UserTimelineEntryFactory::createOne(['bookmark' => $bookmark, 'owner' => $user]);

        $this->request('GET', '/users/me/bookmarks/social/timeline', ['auth_bearer' => $token]);
        $this->assertResponseIsSuccessful();

        $this->assertSame([], $this->getResponseArray()['collection']);
    }

    public function testInstanceTagsFollowBookmarkVisibility(): void
    {
        [$user, $token, $account] = $this->createAuthenticatedUserAccount('testuser', 'test');

        $userTag = UserTagFactory::createOne(['owner' => $user, 'name' => 'Visible Tag', 'isPublic' => true]);
        $bookmark = BookmarkFactory::createOne([
            'account' => $account,
            'isPublic' => true,
            'userTags' => new ArrayCollection([$userTag]),
        ]);

        foreach ([true, false, true] as $isPublic) {
            $this->request('PATCH', '/users/me/bookmarks/' . $bookmark->id, [
                'auth_bearer' => $token,
                'json' => ['isPublic' => $isPublic],
            ]);
            $this->assertResponseIsSuccessful();

            $this->entityManager->clear();
            $reloaded = $this->entityManager->getRepository(Bookmark::class)->find($bookmark->id);
            $this->assertCount($isPublic ? 1 : 0, $reloaded->instanceTags);
        }
    }
}
