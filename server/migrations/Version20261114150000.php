<?php

namespace DoctrineMigrations;

use App\Api\Helper\UrlHelper;
use Doctrine\DBAL\ParameterType;
use Doctrine\DBAL\Schema\Schema;
use Doctrine\Migrations\AbstractMigration;

final class Version20261114150000 extends AbstractMigration
{
    public function getDescription(): string
    {
        return 'Recompute bookmark normalized_url so host and path case no longer distinguish the same URL';
    }

    public function up(Schema $schema): void
    {
        $bookmarks = $this->connection->fetchAllAssociative('SELECT id, url, normalized_url FROM bookmark');
        foreach ($bookmarks as $bookmark) {
            $normalizedUrl = UrlHelper::normalize($bookmark['url']);
            if ($normalizedUrl === $bookmark['normalized_url']) {
                continue;
            }

            $this->addSql(
                'UPDATE bookmark SET normalized_url = :normalized_url WHERE id = :id',
                [
                    'normalized_url' => $normalizedUrl,
                    'id' => $bookmark['id'],
                ],
                [
                    'normalized_url' => ParameterType::STRING,
                    'id' => ParameterType::STRING,
                ]
            );
        }
    }

    public function down(Schema $schema): void
    {
    }
}
