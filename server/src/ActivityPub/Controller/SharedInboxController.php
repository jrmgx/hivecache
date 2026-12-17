<?php

namespace App\ActivityPub\Controller;

use App\ActivityPub\Message\ReceiveSharedInboxMessage;
use App\Api\Config\RouteAction;
use App\Api\Config\RouteType;
use App\Api\Helper\RateLimitHelper;
use App\Api\Response\ActivityPubResponseBuilder;
use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\DependencyInjection\Attribute\Target;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Messenger\MessageBusInterface;
use Symfony\Component\RateLimiter\RateLimiterFactoryInterface;
use Symfony\Component\Routing\Attribute\Route;

#[Route(path: '/ap', name: RouteType::ActivityPub->value)]
class SharedInboxController extends AbstractController
{
    public function __construct(
        private readonly ActivityPubResponseBuilder $activityPubResponseBuilder,
        private readonly MessageBusInterface $messageBus,
        #[Target('inbox')]
        private readonly RateLimiterFactoryInterface $inboxLimiter,
    ) {
    }

    #[Route(path: '/inbox', name: RouteAction::SharedInbox->value, methods: ['GET', 'POST'])]
    public function inbox(
        Request $request,
    ): JsonResponse {
        RateLimitHelper::consumeOrThrow($this->inboxLimiter, $request->getClientIp());

        $this->messageBus->dispatch(new ReceiveSharedInboxMessage(
            $request->getContent(),
            $request->getHost(),
            $request->getMethod(),
            $request->getRequestUri(),
            $request->headers->all(),
            new \DateTimeImmutable(),
        ));

        return $this->activityPubResponseBuilder->ok();
    }
}
