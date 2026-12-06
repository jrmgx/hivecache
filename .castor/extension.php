<?php

namespace extension;

use Castor\Attribute\AsTask;

use function Castor\context;
use function Castor\fs;
use function Castor\io;
use function Castor\run;

#[AsTask(description: 'Install dependencies')]
function install(): void
{
    io()->title('Install dependencies');

    run('yarn install', context: context()->withWorkingDirectory('./shared'));
    run('yarn install', context: context()->withWorkingDirectory('./extension'));
}

#[AsTask(description: 'Build the production artifact')]
function build(): void
{
    io()->title('Build the production artifact');

    $extensionDir = './extension';
    $context = context()->withWorkingDirectory($extensionDir);

    run('yarn build', context: $context);

    io()->section('Creating web extension zip file');

    $zipPath = $extensionDir . '/hivecache-extension.zip';
    $zip = new \ZipArchive();

    if (true !== $zip->open($zipPath, \ZipArchive::CREATE | \ZipArchive::OVERWRITE)) {
        throw new \RuntimeException("Cannot create zip file: {$zipPath}");
    }

    try {
        fs()->copy($extensionDir . '/manifest-prod.json', $extensionDir . '/manifest.json', overwriteNewerFiles: true);

        $files = [
            'manifest.json',
            'popup.html',
            'options.html',
            'background.js',
            'content.js',
            'popup.js',
            'options.js',
            'icons/icon-16.png',
            'icons/icon-32.png',
            'icons/icon-48.png',
            'icons/icon-128.png',
            'lib/tom-select.complete.min.js',
            'lib/tom-select.css',
        ];

        foreach ($files as $file) {
            $filePath = $extensionDir . '/' . $file;
            if (!file_exists($filePath)) {
                io()->error("File not found: {$file}");

                return;
            }
            $zip->addFile($filePath, $file);
            io()->writeln("Added: {$file}");
        }

        $zip->close();
    } catch (\Exception $e) {
        io()->error($e->getMessage());
    } finally {
        fs()->copy($extensionDir . '/manifest-dev.json', $extensionDir . '/manifest.json', overwriteNewerFiles: true);
    }

    io()->success("Web extension zip created: {$zipPath}");
}

#[AsTask(description: 'Build the store packages (extension zip + source zip for the Firefox review)')]
function release(): void
{
    build();

    io()->section('Creating source code zip file (Firefox Add-ons review)');

    $status = run('git status --porcelain -- extension shared', context: context()->withQuiet())->getOutput();
    if ('' !== mb_trim($status)) {
        io()->warning('extension/ or shared/ has uncommitted changes, they are not in the source zip (it is built from HEAD).');
    }

    $sourcePath = './extension/hivecache-extension-source.zip';
    run(['git', 'archive', '--format=zip', '-o', $sourcePath, 'HEAD', 'extension', 'shared', '.castor/extension.php']);

    $version = json_decode((string) file_get_contents('./extension/manifest-prod.json'), true)['version'];
    io()->success([
        "Release {$version} ready:",
        'extension/hivecache-extension.zip (Chrome Web Store and Firefox Add-ons)',
        "{$sourcePath} (Firefox Add-ons source code)",
    ]);
}

#[AsTask(description: 'Build the extension and open the Safari app project in Xcode (archive and upload from Xcode)')]
function safari(): void
{
    io()->title('Prepare the Safari release');

    run('yarn build', context: context()->withWorkingDirectory('./extension'));
    run(['open', 'apple/HiveCache.xcodeproj']);

    io()->success('In Xcode: select the "HiveCache (macOS)" or "HiveCache (iOS)" scheme, then Product > Archive > Distribute App.');
}

#[AsTask(description: 'Start the dev server in watch mode', aliases: ['extension:start'])]
function watch(): void
{
    io()->title('Started the dev server in watch mode');

    run('yarn watch', context: context()->withWorkingDirectory('./extension'));
}

#[AsTask(description: 'Type check TypeScript files')]
function typecheck(): void
{
    io()->title('Type check TypeScript files');

    run('yarn typecheck', context: context()->withWorkingDirectory('./extension'));
}

#[AsTask(description: 'Clean build artifacts')]
function clean(): void
{
    io()->title('Clean build artifacts');

    run('yarn clean', context: context()->withWorkingDirectory('./extension'));
}

#[AsTask(description: 'Lint code')]
function lint(): void
{
    io()->title('Lint code');

    run('yarn run lint', context: context()->withWorkingDirectory('./extension'));
}
