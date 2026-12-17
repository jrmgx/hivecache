<?php

namespace App\ActivityPub\MessageHandler;

use App\ActivityPub\AccountFetch;
use App\ActivityPub\Exception\SignatureException;
use App\ActivityPub\Message\SignedMessageInterface;
use App\ActivityPub\SignatureHelper;
use App\Entity\Account;
use Symfony\Component\DependencyInjection\Attribute\Autowire;
use Symfony\Component\Messenger\Exception\UnrecoverableMessageHandlingException;

abstract readonly class AbstractSignedMessageHandler
{
    public function __construct(
        #[Autowire('%instanceHost%')]
        private string $instanceHost,
        #[Autowire('%env(APP_ENV)%')]
        private string $appEnv,
        private AccountFetch $accountFetch,
    ) {
    }

    /**
     * @return Account The account that signed the message
     */
    protected function validateMessageOrThrow(SignedMessageInterface $message): Account
    {
        $headers = $message->headers;
        // Here we fake header/host so they match our dev instance (when behind a tunnel for example)
        if ('prod' !== $this->appEnv) {
            $headers['host'] = [$this->instanceHost];
        }

        // Normalize headers for verification (lowercase keys, array values)
        $normalizedHeaders = [];
        foreach ($headers as $headerName => $headerValue) {
            $normalizedName = mb_strtolower($headerName);
            $normalizedHeaders[$normalizedName] = \is_array($headerValue) ? $headerValue : [$headerValue];
        }

        $signatureHeader = $normalizedHeaders['signature'][0]
            ?? throw new UnrecoverableMessageHandlingException('Missing signature header.');

        try {
            $signatureData = SignatureHelper::parseSignatureHeader($signatureHeader);
            SignatureHelper::assertInboxRequirements($signatureData, $normalizedHeaders, $message->receivedAt);
        } catch (SignatureException $e) {
            throw new UnrecoverableMessageHandlingException('Invalid signature: ' . $e->getMessage());
        }

        $actorUri = explode('#', $signatureData['keyId'], 2)[0];
        $account = $this->accountFetch->fetchFromUri($actorUri);

        $isValid = SignatureHelper::verify(
            (string) parse_url($message->uri, \PHP_URL_PATH),
            $account->publicKey
                ?? throw new UnrecoverableMessageHandlingException('Account has no public key: ' . $actorUri),
            $signatureData,
            $normalizedHeaders,
            $message->body
        );

        if (!$isValid) {
            throw new UnrecoverableMessageHandlingException('Signature verification failed for actor: ' . $actorUri);
        }

        return $account;
    }

    /**
     * An activity can only be sent by the actor it is about: the signature proves who sent it,
     * the actor written in the payload proves nothing.
     */
    protected function assertSignedBy(mixed $actorUri, Account $signer): void
    {
        if ($actorUri !== $signer->uri) {
            throw new UnrecoverableMessageHandlingException('Activity actor does not match the signer: ' . $signer->uri);
        }
    }
}
