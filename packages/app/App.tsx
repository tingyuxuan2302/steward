import { mount } from 'nsh'
import { Root } from './app/Root'
import { realDeps, startApp } from './app/boot'
import { restoreUserAvatar } from './app/avatar'
import { restoreHiddenRepos } from './app/hiddenRepos'
import { restorePanes } from './app/paneWidth'
import { restoreRecentSearches } from './app/recentSearches'
import { restoreTheme } from './app/theme'

void restoreTheme()
void restorePanes()
void restoreHiddenRepos()
void restoreRecentSearches()
void restoreUserAvatar()
void startApp(realDeps)
mount(Root)
