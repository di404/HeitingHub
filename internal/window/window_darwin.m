#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

@interface HubDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate>
@property(strong) NSURL *url;
@property(strong) NSWindow *window;
@property(strong) WKWebView *web;
@property(assign) BOOL hasVisibility;
@property(assign) BOOL lastVisible;
@end

@implementation HubDelegate

- (void)applicationDidFinishLaunching:(NSNotification *)note {
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    config.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
    config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
    // Keep mixing while the window is covered or minimised.
    config.preferences.inactiveSchedulingPolicy = WKInactiveSchedulingPolicyNone;
    [config.userContentController addScriptMessageHandler:self name:@"window"];

    NSRect frame = NSMakeRect(0, 0, 1440, 900);
    self.web = [[WKWebView alloc] initWithFrame:frame configuration:config];
    self.web.UIDelegate = self;
    self.web.navigationDelegate = self;
    self.web.underPageBackgroundColor = [NSColor colorWithSRGBRed:0.055 green:0.055 blue:0.06 alpha:1];
    self.web.inspectable = getenv("HEITINGHUB_DEBUG") != NULL;

    self.window = [[NSWindow alloc] initWithContentRect:frame
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable |
                  NSWindowStyleMaskResizable | NSWindowStyleMaskFullSizeContentView
        backing:NSBackingStoreBuffered defer:NO];
    self.window.title = @"黑听 Hub";
    self.window.titlebarAppearsTransparent = YES;
    self.window.titleVisibility = NSWindowTitleHidden;
    self.window.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    self.window.backgroundColor = self.web.underPageBackgroundColor;
    self.window.minSize = NSMakeSize(900, 600);
    self.window.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
    self.window.releasedWhenClosed = NO;
    self.window.delegate = self;
    // An empty toolbar makes the title bar as tall as the page's top bar.
    NSToolbar *toolbar = [[NSToolbar alloc] initWithIdentifier:@"main"];
    self.window.toolbar = toolbar;
    self.window.toolbarStyle = NSWindowToolbarStyleUnifiedCompact;
    self.window.contentView = self.web;
    [self.window center];
    self.window.frameAutosaveName = @"main";
    [self.window makeFirstResponder:self.web];
    [self.window makeKeyAndOrderFront:nil];
    [self.web loadRequest:[NSURLRequest requestWithURL:self.url]];
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)app { return YES; }

- (void)showSettings:(id)sender {
    [self.window makeKeyAndOrderFront:nil];
    [self.web evaluateJavaScript:@"window.__hubShowSettings?.()" completionHandler:nil];
}

- (void)syncVisibility {
    BOOL visible = (self.window.occlusionState & NSWindowOcclusionStateVisible) != 0
        && !self.window.miniaturized
        && !NSApp.hidden;
    if (self.hasVisibility && visible == self.lastVisible) return;
    self.hasVisibility = YES;
    self.lastVisible = visible;
    NSString *js = visible ? @"window.__hubSetVisible?.(true)" : @"window.__hubSetVisible?.(false)";
    [self.web evaluateJavaScript:js completionHandler:nil];
}

- (void)windowDidChangeOcclusionState:(NSNotification *)note { [self syncVisibility]; }
- (void)windowDidMiniaturize:(NSNotification *)note { [self syncVisibility]; }
- (void)windowDidDeminiaturize:(NSNotification *)note { [self syncVisibility]; }
- (void)applicationDidHide:(NSNotification *)note { [self syncVisibility]; }
- (void)applicationDidUnhide:(NSNotification *)note { [self syncVisibility]; }

- (void)webView:(WKWebView *)web didFinishNavigation:(WKNavigation *)navigation {
    self.hasVisibility = NO;
    [self syncVisibility];
}

// In full screen the title bar would cover the page's own top bar.
- (void)windowWillEnterFullScreen:(NSNotification *)note {
    self.window.toolbar.visible = NO;
}

- (void)windowWillExitFullScreen:(NSNotification *)note {
    self.window.toolbar.visible = YES;
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    if ([message.body isEqual:@"drag"]) {
        NSEvent *event = NSApp.currentEvent;
        if (event != nil && (NSEvent.pressedMouseButtons & 1)) [self.window performWindowDragWithEvent:event];
    } else if ([message.body isEqual:@"zoom"]) {
        [self.window performZoom:nil];
    }
}

// The page is ours alone; anything else belongs in the browser.
- (void)webView:(WKWebView *)web decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    NSURL *target = action.request.URL;
    BOOL ours = [target.host isEqual:self.url.host] && [target.port isEqual:self.url.port];
    decide(ours ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)web {
    [web loadRequest:[NSURLRequest requestWithURL:self.url]];
}

@end

static NSMenuItem *submenu(NSMenu *bar, NSString *title) {
    NSMenuItem *item = [bar addItemWithTitle:title action:nil keyEquivalent:@""];
    item.submenu = [[NSMenu alloc] initWithTitle:title];
    return item;
}

static void buildMenu(void) {
    NSMenu *bar = [NSMenu new];
    NSMenu *app = submenu(bar, @"黑听 Hub").submenu;
    [app addItemWithTitle:@"关于黑听 Hub" action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
    [app addItem:NSMenuItem.separatorItem];
    NSMenuItem *settings = [app addItemWithTitle:@"设置…" action:@selector(showSettings:) keyEquivalent:@","];
    settings.target = NSApp.delegate;
    [app addItem:NSMenuItem.separatorItem];
    [app addItemWithTitle:@"隐藏黑听 Hub" action:@selector(hide:) keyEquivalent:@"h"];
    [app addItemWithTitle:@"退出黑听 Hub" action:@selector(terminate:) keyEquivalent:@"q"];
    NSMenu *edit = submenu(bar, @"编辑").submenu;
    [edit addItemWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"];
    [edit addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [edit addItemWithTitle:@"拷贝" action:@selector(copy:) keyEquivalent:@"c"];
    [edit addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [edit addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
    NSMenu *window = submenu(bar, @"窗口").submenu;
    [window addItemWithTitle:@"最小化" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    [window addItemWithTitle:@"关闭" action:@selector(performClose:) keyEquivalent:@"w"];
    NSMenuItem *full = [window addItemWithTitle:@"切换全屏幕" action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
    full.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagControl;
    NSApp.mainMenu = bar;
    NSApp.windowsMenu = window;
}

void runWindow(const char *url) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        NSApp.activationPolicy = NSApplicationActivationPolicyRegular;
        static HubDelegate *delegate;
        delegate = [HubDelegate new];
        delegate.url = [NSURL URLWithString:@(url)];
        NSApp.delegate = delegate;
        buildMenu();
        [NSApp activate];
        [NSApp run];
    }
}

void showError(const char *text) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        NSApp.activationPolicy = NSApplicationActivationPolicyRegular;
        [NSApp activate];
        NSAlert *alert = [NSAlert new];
        alert.messageText = @"黑听 Hub 无法启动";
        alert.informativeText = @(text);
        [alert runModal];
    }
}
