import { mount } from 'nsh'
import { Root } from './app/Root'
import { realDeps, startApp } from './app/boot'
import { restoreHiddenRepos } from './app/hiddenRepos'
import { restorePanes } from './app/paneWidth'
import { restoreTheme } from './app/theme'

void restoreTheme()
void restorePanes()
void restoreHiddenRepos()
void startApp(realDeps)
mount(Root)
