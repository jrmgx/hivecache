<?php

namespace App\Tests\ActivityPub\Controller;

use App\ActivityPub\KeysGenerator;
use App\ActivityPub\SignatureHelper;
use App\Api\Config\RouteAction;
use App\Api\Config\RouteType;
use App\Api\Enum\FollowStatus;
use App\Api\UrlGenerator;
use App\Entity\Account;
use App\Entity\Bookmark;
use App\Entity\UserTimelineEntry;
use App\Factory\AccountFactory;
use App\Factory\BookmarkFactory;
use App\Factory\FollowingFactory;
use App\Factory\UserFactory;
use App\Factory\UserTimelineEntryFactory;
use App\Tests\BaseApiTestCase;

class SharedInboxControllerTest extends BaseApiTestCase
{
    private string $instanceHost;
    private UrlGenerator $urlGenerator;

    protected function setUp(): void
    {
        parent::setUp();
        $this->instanceHost = $this->container->getParameter('instanceHost');
        $this->urlGenerator = $this->container->get(UrlGenerator::class);
    }

    public function testInboxPostCreatesBookmarkAndTimelineEntries(): void
    {
        $keysGenerator = $this->container->get(KeysGenerator::class);
        $keyPair = $keysGenerator->generate();

        $externalActorUri = 'https://external.example.com/users/testuser';
        $externalAccount = AccountFactory::createOne([
            'uri' => $externalActorUri,
            'username' => 'testuser',
            'instance' => 'external.example.com',
            'publicKey' => $keyPair['public'],
            'privateKey' => $keyPair['private'],
        ]);

        $localUser1 = UserFactory::createOne(['username' => 'localuser1']);
        $localAccount1 = AccountFactory::createOne([
            'username' => 'localuser1',
            'owner' => $localUser1,
            'uri' => $this->urlGenerator->generate(RouteType::Profile, RouteAction::Get, ['username' => 'localuser1']),
        ]);

        $localUser2 = UserFactory::createOne(['username' => 'localuser2']);
        $localAccount2 = AccountFactory::createOne([
            'username' => 'localuser2',
            'owner' => $localUser2,
            'uri' => $this->urlGenerator->generate(RouteType::Profile, RouteAction::Get, ['username' => 'localuser2']),
        ]);

        $localUser3 = UserFactory::createOne(['username' => 'localuser3']);
        $localAccount3 = AccountFactory::createOne([
            'username' => 'localuser3',
            'owner' => $localUser3,
            'uri' => $this->urlGenerator->generate(RouteType::Profile, RouteAction::Get, ['username' => 'localuser3']),
        ]);
        $localUser4 = UserFactory::createOne(['username' => 'localuser4']);
        $localAccount4 = AccountFactory::createOne([
            'username' => 'localuser4',
            'owner' => $localUser4,
            'uri' => $this->urlGenerator->generate(RouteType::Profile, RouteAction::Get, ['username' => 'localuser4']),
        ]);

        // localuser3 is waiting for an approval and localuser4 does not follow the sender
        FollowingFactory::createOne(['owner' => $localUser1, 'account' => $externalAccount, 'status' => FollowStatus::Confirmed]);
        FollowingFactory::createOne(['owner' => $localUser2, 'account' => $externalAccount, 'status' => FollowStatus::Confirmed]);
        FollowingFactory::createOne(['owner' => $localUser3, 'account' => $externalAccount, 'status' => FollowStatus::Pending]);

        $noteId = 'https://external.example.com/notes/123';
        $noteUrl = 'https://external.example.com/@testuser/123';
        $bookmarkUrl = 'https://example.com/article';
        $bookmarkTitle = 'Test Article Title';
        $published = '2026-02-04T12:00:00Z';

        $noteObject = [
            'id' => $noteId,
            'type' => 'Note',
            'published' => $published,
            'url' => $noteUrl,
            'attributedTo' => $externalActorUri,
            'to' => ['https://www.w3.org/ns/activitystreams#Public'],
            'cc' => [
                $localAccount1->uri,
                $localAccount2->uri,
                $localAccount3->uri,
                $localAccount4->uri,
                'https://external.example.com/users/testuser/followers',
            ],
            'content' => "<p>{$bookmarkTitle} <a href=\"{$bookmarkUrl}\" target=\"_blank\" rel=\"nofollow noopener noreferrer\"><span class=\"invisible\">https://</span><span class=\"\">example.com/article</span></a></p>",
        ];

        $createActivity = [
            '@context' => [
                'https://www.w3.org/ns/activitystreams',
                [
                    'ostatus' => 'http://ostatus.org#',
                    'atomUri' => 'ostatus:atomUri',
                    'inReplyToAtomUri' => 'ostatus:inReplyToAtomUri',
                    'conversation' => 'ostatus:conversation',
                    'sensitive' => 'as:sensitive',
                    'toot' => 'http://joinmastodon.org/ns#',
                    'votersCount' => 'toot:votersCount',
                    'blurhash' => 'toot:blurhash',
                    'focalPoint' => [
                        '@container' => '@list',
                        '@id' => 'toot:focalPoint',
                    ],
                    'Hashtag' => 'as:Hashtag',
                ],
            ],
            'id' => $noteId . '/activity',
            'type' => 'Create',
            'actor' => $externalActorUri,
            'published' => $published,
            'to' => ['https://www.w3.org/ns/activitystreams#Public'],
            'cc' => $noteObject['cc'],
            'object' => $noteObject,
        ];

        $payload = json_encode($createActivity, \JSON_UNESCAPED_SLASHES);
        $inboxPath = '/ap/inbox';
        $inboxUrl = 'https://' . $this->instanceHost . $inboxPath;
        $signatureHeaders = SignatureHelper::build(
            $inboxUrl,
            $externalAccount->keyId,
            $externalAccount->privateKey,
            $payload
        );

        $server = [
            'CONTENT_TYPE' => 'application/activity+json',
            'HTTP_HOST' => $this->instanceHost,
            'HTTP_DATE' => $signatureHeaders['Date'],
            'HTTP_DIGEST' => $signatureHeaders['Digest'],
            'HTTP_SIGNATURE' => $signatureHeaders['Signature'],
        ];

        $bookmarkCountBefore = $this->entityManager->getRepository(Bookmark::class)->count([]);
        $timelineCountBefore = $this->entityManager->getRepository(UserTimelineEntry::class)->count([]);

        $this->client->enableProfiler();
        $this->client->request('POST', '/ap/inbox', [], [], $server, $payload);

        $this->assertResponseIsSuccessful();
        $this->assertResponseHeaderSame('Content-Type', 'application/activity+json');

        $this->entityManager->clear();

        $bookmarkCountAfter = $this->entityManager->getRepository(Bookmark::class)->count([]);
        $this->assertEquals($bookmarkCountBefore + 1, $bookmarkCountAfter, 'A bookmark should be created');

        $bookmark = $this->entityManager->getRepository(Bookmark::class)->findOneBy(['url' => $bookmarkUrl]);
        $this->assertNotNull($bookmark, 'Bookmark should exist');
        $this->assertEquals($bookmarkTitle, $bookmark->title);
        $this->assertEquals($bookmarkUrl, $bookmark->url);
        $this->assertTrue($bookmark->isPublic);
        $this->assertEquals($externalAccount->id, $bookmark->account->id);

        $timelineCountAfter = $this->entityManager->getRepository(UserTimelineEntry::class)->count([]);
        $this->assertEquals($timelineCountBefore + 2, $timelineCountAfter, 'Only confirmed followers should get a timeline entry');

        $timelineEntry1 = $this->entityManager->getRepository(UserTimelineEntry::class)->findOneBy([
            'owner' => $localUser1,
            'bookmark' => $bookmark,
        ]);
        $this->assertNotNull($timelineEntry1, 'Timeline entry should exist for localuser1');

        $timelineEntry2 = $this->entityManager->getRepository(UserTimelineEntry::class)->findOneBy([
            'owner' => $localUser2,
            'bookmark' => $bookmark,
        ]);
        $this->assertNotNull($timelineEntry2, 'Timeline entry should exist for localuser2');
    }

    public function testInboxPostDeleteRemovesBookmarkAndTimelineEntries(): void
    {
        $keysGenerator = $this->container->get(KeysGenerator::class);
        $keyPair = $keysGenerator->generate();

        $externalActorUri = 'https://external.example.com/users/testuser';
        $externalAccount = AccountFactory::createOne([
            'uri' => $externalActorUri,
            'username' => 'testuser',
            'instance' => 'external.example.com',
            'publicKey' => $keyPair['public'],
            'privateKey' => $keyPair['private'],
        ]);

        $bookmarkUrl = 'https://example.com/article';
        $bookmark = BookmarkFactory::createOne([
            'account' => $externalAccount,
            'title' => 'Test Article',
            'url' => $bookmarkUrl,
            'isPublic' => true,
            'instance' => 'external.example.com',
        ]);

        $localUser1 = UserFactory::createOne(['username' => 'localuser1']);
        $localUser2 = UserFactory::createOne(['username' => 'localuser2']);
        UserTimelineEntryFactory::createOne(['owner' => $localUser1, 'bookmark' => $bookmark]);
        UserTimelineEntryFactory::createOne(['owner' => $localUser2, 'bookmark' => $bookmark]);

        $bookmarkUri = 'https://external.example.com/users/testuser/bookmarks/123';
        $tombstoneId = $bookmarkUri . '#' . $bookmarkUrl;

        $deleteActivity = [
            '@context' => ['https://www.w3.org/ns/activitystreams'],
            'id' => $bookmarkUri . '#delete',
            'type' => 'Delete',
            'actor' => $externalActorUri,
            'object' => [
                'type' => 'Tombstone',
                'id' => $tombstoneId,
            ],
        ];

        $payload = json_encode($deleteActivity, \JSON_UNESCAPED_SLASHES);
        $inboxPath = '/ap/inbox';
        $inboxUrl = 'https://' . $this->instanceHost . $inboxPath;
        $signatureHeaders = SignatureHelper::build(
            $inboxUrl,
            $externalAccount->keyId,
            $externalAccount->privateKey,
            $payload
        );

        $server = [
            'CONTENT_TYPE' => 'application/activity+json',
            'HTTP_HOST' => $this->instanceHost,
            'HTTP_DATE' => $signatureHeaders['Date'],
            'HTTP_DIGEST' => $signatureHeaders['Digest'],
            'HTTP_SIGNATURE' => $signatureHeaders['Signature'],
        ];

        $bookmarkCountBefore = $this->entityManager->getRepository(Bookmark::class)->count([]);
        $timelineCountBefore = $this->entityManager->getRepository(UserTimelineEntry::class)->count([]);

        $this->client->request('POST', '/ap/inbox', server: $server, content: $payload);

        $this->assertResponseIsSuccessful();
        $this->assertResponseHeaderSame('Content-Type', 'application/activity+json');

        $this->entityManager->clear();

        $bookmarkCountAfter = $this->entityManager->getRepository(Bookmark::class)->count([]);
        $this->assertEquals($bookmarkCountBefore - 1, $bookmarkCountAfter, 'Bookmark should be deleted');

        $timelineCountAfter = $this->entityManager->getRepository(UserTimelineEntry::class)->count([]);
        $this->assertEquals($timelineCountBefore - 2, $timelineCountAfter, 'Timeline entries should be deleted');

        $remainingBookmark = $this->entityManager->getRepository(Bookmark::class)->findOneBy(['url' => $bookmarkUrl]);
        $this->assertNull($remainingBookmark, 'Bookmark should no longer exist');
    }

    public function testInboxPostDeleteRefusesActorOtherThanSigner(): void
    {
        $keysGenerator = $this->container->get(KeysGenerator::class);
        $attackerKeyPair = $keysGenerator->generate();
        $attackerAccount = AccountFactory::createOne([
            'uri' => 'https://evil.example.com/users/attacker',
            'username' => 'attacker',
            'instance' => 'evil.example.com',
            'publicKey' => $attackerKeyPair['public'],
            'privateKey' => $attackerKeyPair['private'],
        ]);

        $victimUser = UserFactory::createOne(['username' => 'victim']);
        $victimAccount = AccountFactory::createOne([
            'username' => 'victim',
            'owner' => $victimUser,
            'uri' => $this->urlGenerator->generate(RouteType::Profile, RouteAction::Get, ['username' => 'victim']),
        ]);
        $bookmarkUrl = 'https://example.com/article';
        BookmarkFactory::createOne(['account' => $victimAccount, 'url' => $bookmarkUrl, 'isPublic' => true]);

        $payload = json_encode([
            '@context' => ['https://www.w3.org/ns/activitystreams'],
            'id' => 'https://evil.example.com/delete/1',
            'type' => 'Delete',
            'actor' => $victimAccount->uri,
            'object' => ['type' => 'Tombstone', 'id' => $victimAccount->uri . '/bookmarks/1#' . $bookmarkUrl],
        ], \JSON_UNESCAPED_SLASHES);

        $this->postSignedToSharedInbox($payload, $attackerAccount->keyId, $attackerAccount->privateKey);

        $this->assertResponseStatusCodeSame(500);
        $this->entityManager->clear();
        $this->assertCount(1, $this->entityManager->getRepository(Bookmark::class)->findBy(['url' => $bookmarkUrl]));
    }

    public function testInboxPostRefusesSignatureWithoutDigest(): void
    {
        [$account, $payload] = $this->externalAccountAndDeletePayload();
        $signatureHeaders = SignatureHelper::build('https://' . $this->instanceHost . '/ap/inbox', $account->keyId, $account->privateKey);

        $this->client->request('POST', '/ap/inbox', server: [
            'CONTENT_TYPE' => 'application/activity+json',
            'HTTP_HOST' => $this->instanceHost,
            'HTTP_DATE' => $signatureHeaders['Date'],
            'HTTP_SIGNATURE' => $signatureHeaders['Signature'],
        ], content: $payload);

        $this->assertResponseStatusCodeSame(500);
    }

    public function testInboxPostRefusesStaleDate(): void
    {
        [$account, $payload] = $this->externalAccountAndDeletePayload();
        $signatureHeaders = SignatureHelper::build('https://' . $this->instanceHost . '/ap/inbox', $account->keyId, $account->privateKey, $payload);
        $staleDate = new \DateTimeImmutable('-2 hours', new \DateTimeZone('UTC'))->format(SignatureHelper::HTTP_DATE_FORMAT);

        $this->client->request('POST', '/ap/inbox', server: [
            'CONTENT_TYPE' => 'application/activity+json',
            'HTTP_HOST' => $this->instanceHost,
            'HTTP_DATE' => $staleDate,
            'HTTP_DIGEST' => $signatureHeaders['Digest'],
            'HTTP_SIGNATURE' => $signatureHeaders['Signature'],
        ], content: $payload);

        $this->assertResponseStatusCodeSame(500);
    }

    /**
     * @return array{0: Account, 1: string}
     */
    private function externalAccountAndDeletePayload(): array
    {
        $keyPair = $this->container->get(KeysGenerator::class)->generate();
        $account = AccountFactory::createOne([
            'uri' => 'https://external.example.com/users/testuser',
            'username' => 'testuser',
            'instance' => 'external.example.com',
            'publicKey' => $keyPair['public'],
            'privateKey' => $keyPair['private'],
        ]);

        $payload = json_encode([
            '@context' => ['https://www.w3.org/ns/activitystreams'],
            'id' => $account->uri . '/delete/1',
            'type' => 'Delete',
            'actor' => $account->uri,
            'object' => ['type' => 'Tombstone', 'id' => $account->uri . '/bookmarks/1#https://example.com/article'],
        ], \JSON_UNESCAPED_SLASHES);

        return [$account, $payload];
    }

    private function postSignedToSharedInbox(string $payload, string $keyId, string $privateKey): void
    {
        $signatureHeaders = SignatureHelper::build('https://' . $this->instanceHost . '/ap/inbox', $keyId, $privateKey, $payload);

        $this->client->request('POST', '/ap/inbox', server: [
            'CONTENT_TYPE' => 'application/activity+json',
            'HTTP_HOST' => $this->instanceHost,
            'HTTP_DATE' => $signatureHeaders['Date'],
            'HTTP_DIGEST' => $signatureHeaders['Digest'],
            'HTTP_SIGNATURE' => $signatureHeaders['Signature'],
        ], content: $payload);
    }
}
